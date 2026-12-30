import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { latestResults } from "../shared/latest-results";
import { buildEvidenceMediaUrl } from "../shared/project-identity";
import { resolveTextDir, typedTextDir, taskName, type BoardLocale, type BoardSnapshot, type TaskItem } from "../shared/ui-model";
import { ModalPortal, openOver } from "./ModalPortal";
import { ProjectAvatar } from "./ProjectAvatar";
import { hasWord, searchable, searchWords } from "./search-words";
import { agoText, useKept } from "./ui";
import { arabic } from "../shared/arabic";

const FIRST = 40;

/** Where he was in the list when he opened a result. `offset` is how far below the edge of the list its row stood. */
type Place = { query: string; shown: number; opened: string | null; offset: number };
const START: Place = { query: "", shown: FIRST, opened: null, offset: 0 };

/** Everything the team finished, the newest first, with a search over it. */
export function AllResults({
  open,
  onClose,
  snapshot,
  locale,
  onOpenTask,
}: {
  open: boolean;
  onClose: () => void;
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
}) {
  const [place, setPlace] = useKept("all-results", START);
  const close = () => {
    setPlace(() => START);
    onClose();
  };
  return (
    <ModalPortal open={open} onClose={close}>
      {open ? (
        <Results
          place={place}
          onPlace={(next) => setPlace((was) => ({ ...was, ...next }))}
          onClose={close}
          snapshot={snapshot}
          locale={locale}
          onOpenTask={(taskId) => openOver(() => onOpenTask(taskId), onClose)}
        />
      ) : null}
    </ModalPortal>
  );
}

export type Finished = { task: TaskItem; project: string; pictures: readonly string[] };

/** Everything the team finished in projects he has not hidden, the newest first. */
export function finishedWork(board: Pick<BoardSnapshot, "projects" | "tasks" | "evidence">): Finished[] {
  const projects = new Map(board.projects.filter((p) => !p.hidden).map((p) => [p.projectId, p.name]));
  const pictures = new Map(latestResults(board, { limit: Infinity, finishedOnly: true }).map((r) => [r.taskId, r.images]));
  return board.tasks
    .filter((t) => t.stage === "done" && projects.has(t.projectId))
    .map((task) => ({ task, project: projects.get(task.projectId)!, pictures: pictures.get(task.id) ?? [] }))
    .sort((a, b) => finishedAt(b) - finishedAt(a));
}

export const finishedAt = ({ task }: Finished) => task.finishedAt ?? task.updatedAt;

/** The days as he counts them. The week begins on Monday. */
function byAge(results: readonly Finished[], ar: boolean, now = new Date()): Array<{ title: string; results: Finished[] }> {
  const day = (back: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
  const sinceMonday = (now.getDay() + 6) % 7;
  const groups = [
    { title: ar ? arabic`اليوم` : "Today", from: day(0) },
    { title: ar ? arabic`هذا الأسبوع` : "This week", from: day(sinceMonday) },
    { title: ar ? arabic`الأسبوع الماضي` : "Last week", from: day(sinceMonday + 7) },
    { title: ar ? arabic`أقدم` : "Older", from: -Infinity },
  ];
  return groups.flatMap(({ title, from }, i) => {
    const its = results.filter((result) => finishedAt(result) >= from && !(i > 0 && finishedAt(result) >= groups[i - 1]!.from));
    return its.length > 0 ? [{ title, results: its }] : [];
  });
}

/** The newest picture that is still there: agents clear their build folders. */
function Sign({ result: { task, project, pictures } }: { result: Finished }) {
  const [lost, setLost] = useState<ReadonlySet<string>>(new Set());
  const picture = pictures.find((path) => !lost.has(path));
  if (picture === undefined) return <ProjectAvatar projectId={task.projectId} name={project} size="md" />;
  return (
    <img
      key={picture}
      className="cc-result-thumb"
      src={buildEvidenceMediaUrl(picture)}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setLost((was) => new Set(was).add(picture))}
    />
  );
}

export function ResultRows({
  results,
  startAt = null,
  locale,
  onOpenTask,
}: {
  results: readonly Finished[];
  /** In a window: the row that has the focus when it opens. */
  startAt?: string | null;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
}) {
  const now = Date.now();
  return (
    <ul className="cc-home-list cc-sheet-list">
      {results.map((result) => {
        const { task, project } = result;
        const title = taskName(task);
        return (
          <li key={task.id}>
            <button
              type="button"
              className="cc-project-row"
              data-cc-autofocus={task.id === startAt ? "" : undefined}
              onClick={() => onOpenTask(task.id)}
            >
              <Sign result={result} />
              <span className="cc-project-row-text">
                <span className="cc-answer-title" dir={resolveTextDir(title, locale)}>
                  {title}
                </span>
                <span className="cc-result-meta">
                  <bdi>{project}</bdi>
                  <span>{agoText(finishedAt(result), now, locale === "ar")}</span>
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Results({
  place: { query, shown, opened, offset },
  onPlace,
  onClose,
  snapshot,
  locale,
  onOpenTask,
}: {
  place: Place;
  onPlace: (next: Partial<Place>) => void;
  onClose: () => void;
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
}) {
  const ar = locale === "ar";
  const list = useRef<HTMLDivElement>(null);
  const all = useMemo(
    () =>
      finishedWork(snapshot).map((result) => ({
        result,
        ...searchable(`${result.task.ownerTitle ?? ""} ${result.task.title} ${result.task.targetOutcome}`, result.project),
      })),
    [snapshot.projects, snapshot.tasks, snapshot.evidence],
  );
  const words = searchWords(query);
  let found = all.filter((one) => words.every((word) => hasWord(one, word)));
  if (found.length === 0) {
    // Nothing with all of his words: then what has the most of them. The shortest ones stand in nearly every text.
    const hits = all.map((one) => words.filter((word) => word.length > 2 && hasWord(one, word)).length);
    const most = Math.max(1, ...hits);
    found = all.filter((_, i) => hits[i] === most);
  }

  const topOf = (row: Element) => row.getBoundingClientRect().top - list.current!.getBoundingClientRect().top;
  const rowOf = (at: number) => list.current?.querySelectorAll<HTMLElement>("li > button")[at];
  // The row he came back from stands where it stood, also when newer work has come in above it.
  useLayoutEffect(() => {
    const row = list.current?.querySelector("[data-cc-autofocus]");
    if (row) list.current!.scrollTop += topOf(row) - offset;
  }, []);
  // Whoever goes on with the keyboard after "Show more" goes on with the first new row.
  const more = useRef(0);
  useLayoutEffect(() => {
    if (more.current > 0) rowOf(more.current)?.focus({ preventScroll: true });
    more.current = 0;
  }, [shown]);

  return (
    <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"}>
      <div className="cc-sheet" role="dialog" aria-modal="true" aria-labelledby="cc-all-results">
        <div className="cc-sheet-head">
          <h2 id="cc-all-results">{ar ? arabic`كل النتائج` : "All results"}</h2>
          <button type="button" className="cc-round-btn" onClick={onClose} aria-label={ar ? arabic`إغلاق` : "Close"}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <input
          type="search"
          className="cc-field"
          value={query}
          dir={typedTextDir(query, locale)}
          aria-label={ar ? arabic`ابحث في النتائج` : "Search the results"}
          placeholder={ar ? arabic`ابحث في النتائج` : "Find a result"}
          onChange={(e) => {
            onPlace({ query: e.target.value, shown: FIRST });
            list.current!.scrollTop = 0;
          }}
        />
        <div ref={list} className="cc-sheet-rows">
          {byAge(found.slice(0, shown).map(({ result }) => result), ar).map(({ title, results }) => (
            <section key={title} aria-label={title}>
              <h3 className="cc-list-heading">{title}</h3>
              <ResultRows
                results={results}
                startAt={opened}
                locale={locale}
                onOpenTask={(taskId) => {
                  const row = rowOf(found.findIndex(({ result }) => result.task.id === taskId));
                  onPlace({ opened: taskId, offset: row ? topOf(row) : 0 });
                  onOpenTask(taskId);
                }}
              />
            </section>
          ))}
          {/* Always there: a screen reader tells only what changes in it. */}
          <p className="cc-owner-card-note" role="status">
            {found.length > 0 ? null : ar ? arabic`لا نتيجة بهذا الاسم. جرّب كلمة أخرى.` : "Nothing found. Try another word."}
          </p>
          {found.length > shown ? (
            <button
              type="button"
              className="cc-answer-btn"
              onClick={() => {
                more.current = shown;
                onPlace({ shown: shown + FIRST });
              }}
            >
              {ar ? arabic`أظهر المزيد` : "Show more"}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
