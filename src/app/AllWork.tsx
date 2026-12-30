import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { OwnerQueue } from "../shared/owner-queue";
import { resolveTextDir, typedTextDir, taskName, type BoardLocale, type BoardSnapshot, type ProjectProfile, type TaskItem } from "../shared/ui-model";
import { restsForHim, whyNotYet, workGroups, workState, type WorkGroup } from "./project-work";
import { openOver } from "./ModalPortal";
import { hasWord, searchable, searchWords } from "./search-words";
import { Sheet } from "./Sheet";
import { Chevron, countOf, ThinBar, useKept } from "./ui";
import { arabic } from "../shared/arabic";

const FIRST = 40;

/** Where he was in the list when he opened a piece of work. `offset` is how far below the edge of the list its row stood. */
type Place = { query: string; opened: string | null; offset: number };
const START: Place = { query: "", opened: null, offset: 0 };

type RowProps = {
  snapshot: BoardSnapshot;
  project: ProjectProfile;
  asks: ReadonlySet<string>;
  managerAtWork: boolean;
  locale: BoardLocale;
  onOpenTask: (taskId: string, row: Element) => void;
  /** The row that has the focus when the list opens. */
  startAt: string | null;
};

/** Everything on the plan of one project, by its stages, with a search over it. */
export function AllWork({
  open,
  onClose,
  queue,
  ...rest
}: Omit<RowProps, "asks" | "startAt" | "onOpenTask"> & {
  open: boolean;
  onClose: () => void;
  queue: OwnerQueue;
  onOpenTask: (taskId: string) => void;
}) {
  const ar = rest.locale === "ar";
  const [place, setPlace] = useKept(`all work of ${rest.project.projectId}`, START);
  const close = () => {
    setPlace(() => START);
    onClose();
  };
  return (
    <Sheet open={open} onClose={close} locale={rest.locale} title={ar ? arabic`كل أعمال ${rest.project.name}` : `All work of ${rest.project.name}`}>
      <Plan
        {...rest}
        asks={restsForHim(rest.snapshot, queue)}
        place={place}
        onPlace={(next) => setPlace((was) => ({ ...was, ...next }))}
        onOpenTask={(taskId) => openOver(() => rest.onOpenTask(taskId), onClose)}
      />
    </Sheet>
  );
}

function Plan({
  place: { query, opened, offset },
  onPlace,
  onOpenTask,
  ...rest
}: Omit<RowProps, "startAt" | "onOpenTask"> & {
  place: Place;
  onPlace: (next: Partial<Place>) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const { snapshot, project, locale } = rest;
  const ar = locale === "ar";
  const list = useRef<HTMLDivElement>(null);
  const topOf = (row: Element) => row.getBoundingClientRect().top - list.current!.getBoundingClientRect().top;
  // The row he came back from stands where it stood.
  useLayoutEffect(() => {
    const row = list.current!.querySelector("[data-cc-autofocus]");
    if (row) list.current!.scrollTop += topOf(row) - offset;
  }, []);
  const rows: RowProps = {
    ...rest,
    startAt: opened,
    onOpenTask: (taskId, row) => {
      onPlace({ opened: taskId, offset: topOf(row) });
      onOpenTask(taskId);
    },
  };
  const groups = useMemo(() => workGroups(snapshot, project.projectId), [snapshot.tasks, snapshot.milestones, project.projectId]);
  const words = searchWords(query);
  const found = useMemo(
    () =>
      groups
        .flatMap((g) => g.tasks)
        .filter((task) => {
          const written = searchable(`${taskName(task)} ${task.title} ${task.targetOutcome}`);
          return words.every((word) => hasWord(written, word));
        }),
    [groups, query],
  );
  return (
    <>
      <input
        type="search"
        className="cc-field"
        value={query}
        dir={typedTextDir(query, locale)}
        aria-label={ar ? arabic`ابحث في الأعمال` : "Search the work"}
        placeholder={ar ? arabic`ابحث عن عمل` : "Find work"}
        onChange={(e) => {
          onPlace({ query: e.target.value });
          list.current!.scrollTop = 0;
        }}
      />
      <div ref={list} className="cc-sheet-rows">
        {words.length === 0 ? (
          groups.map((group) => <Stage key={group.id} {...rows} group={group} only={groups.length === 1} />)
        ) : found.length > 0 ? (
          <WorkRows {...rows} tasks={found} />
        ) : (
          <p className="cc-owner-card-note" role="status">
            {ar ? arabic`لا عمل بهذا الاسم. جرّب كلمة أخرى.` : "Nothing found. Try another word."}
          </p>
        )}
      </div>
    </>
  );
}

function Stage({ group, only, ...rows }: RowProps & { group: WorkGroup; /** The plan has no other part, so it needs no name. */ only: boolean }) {
  const ar = rows.locale === "ar";
  const id = useId();
  const total = group.tasks.length;
  const [open, setOpen] = useState(only || group.done < total || group.tasks.some((t) => t.id === rows.startAt));
  const title = group.title ?? (only ? (ar ? arabic`الأعمال` : "Work") : ar ? arabic`أعمال أخرى` : "Other work");
  const count = ar ? arabic`${group.done} من ${total}` : `${group.done} of ${total}`;
  return (
    <section className="cc-stage" aria-labelledby={id}>
      <h3>
        <button type="button" id={id} className="cc-stage-btn" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
          <span className="cc-stage-title" dir={resolveTextDir(title, rows.locale)}>
            {title}
          </span>
          <span className="cc-stage-count">{count}</span>
          <Chevron open={open} />
        </button>
      </h3>
      {/* The number beside the name says it already. */}
      <span aria-hidden="true">
        <ThinBar pct={(group.done / total) * 100} label={title} />
      </span>
      {open ? <WorkRows {...rows} tasks={group.tasks} foldFinished={group.done < total} /> : null}
    </section>
  );
}

export function WorkRows({
  tasks,
  foldFinished = false,
  snapshot,
  project,
  asks,
  managerAtWork,
  locale,
  onOpenTask,
  startAt,
}: RowProps & { tasks: readonly TaskItem[]; /** Finished work steps back behind one line. */ foldFinished?: boolean }) {
  const ar = locale === "ar";
  const start = tasks.findIndex((t) => t.id === startAt);
  // As far as the row he came back from. Finished work stands last.
  const [shown, setShown] = useState(Math.max(1, Math.ceil((start + 1) / FIRST)) * FIRST);
  const [all, setAll] = useState(!foldFinished || tasks[start]?.stage === "done");
  const listed = all ? tasks : tasks.filter((t) => t.stage !== "done");
  const finished = tasks.length - listed.length;
  const visible = listed.slice(0, shown);
  // Whoever goes on with the keyboard after "Show more" goes on with the first new row.
  const list = useRef<HTMLUListElement>(null);
  const more = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (more.current !== null) list.current!.querySelectorAll<HTMLElement>("li > button")[more.current]?.focus({ preventScroll: true });
    more.current = null;
  }, [shown, all]);
  return (
    <>
      <ul ref={list} className="cc-home-list cc-sheet-list">
        {visible.map((task) => {
          const name = taskName(task);
          const state = workState(task, snapshot, project, asks, ar, managerAtWork);
          const reason = task.stage === "backlog" && !asks.has(task.id) ? whyNotYet(task, snapshot, ar) : null;
          return (
            <li key={task.id}>
              <button
                type="button"
                className="cc-project-row"
                data-cc-autofocus={task.id === startAt ? "" : undefined}
                onClick={(e) => onOpenTask(task.id, e.currentTarget)}
              >
                <span className="cc-project-row-text">
                  <span className={state.tone === "done" ? "cc-work-name cc-work-done" : "cc-work-name"} dir={resolveTextDir(name, locale)}>
                    {name}
                  </span>
                  <span className={`cc-state cc-state-${state.tone}`}>{reason ?? state.text}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {listed.length > shown ? (
        <button
          type="button"
          className="cc-answer-btn"
          onClick={() => {
            more.current = visible.length;
            setShown((n) => n + FIRST);
          }}
        >
          {ar ? arabic`أظهر المزيد` : "Show more"}
        </button>
      ) : finished > 0 ? (
        <button
          type="button"
          className="cc-quiet-btn"
          onClick={() => {
            more.current = visible.length;
            setAll(true);
          }}
        >
          {ar
            ? arabic`أظهر ما أُنجز: ${countOf(finished, ar, { one: arabic`عمل واحد`, two: arabic`عملان`, few: arabic`أعمال`, many: arabic`عملاً`, hundred: arabic`عمل`, en: ["", ""] })}`
            : `Show ${finished} finished`}
        </button>
      ) : null}
    </>
  );
}
