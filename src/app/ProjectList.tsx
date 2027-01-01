import { useEffect, useRef, useState, type DragEvent } from "react";
import type { OwnerQueue } from "../shared/owner-queue";
import { computeProjectProgress, type BoardLocale, type BoardSnapshot, type ProjectProfile } from "../shared/ui-model";
import { useAtWork } from "./ChatRoom";
import { isFocusFree } from "./KeepFocus";
import type { Place } from "./page-steps";
import { projectNow, waitingIn, waitingText } from "./project-now";
import { ProjectAvatar } from "./ProjectAvatar";
import { countOf, isolated, Onward, ThinBar } from "./ui";
import { arabic } from "../shared/arabic";
import { projectStages, stagesInShort, stagesPct } from "../shared/finish";

/** More of them than this is not read at a glance; the line below the list leads to all. */
const FIRST_ROWS = 8;

/** Puts a project before or after another one of the same list. */
function moved(ids: readonly string[], id: string, target: string, after: boolean): string[] {
  const rest = ids.filter((other) => other !== id);
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id);
  return rest;
}

/** How much of the work is finished, in whole words. */
const doneOf = (done: number, total: number, ar: boolean) =>
  `${done} ${ar ? arabic`من` : "of"} ${countOf(total, ar, {
    one: arabic`عمل واحد`,
    two: arabic`عملين`,
    few: arabic`أعمال`,
    many: arabic`عملاً`,
    hundred: arabic`عمل`,
    en: ["task", "tasks"],
  })}`;

/**
 * One row per project: how far it is, and what waits there for him or happens in it now. Pinned projects
 * stand on top and can be dragged into another order, or moved with Alt and the arrow keys.
 */
export function ProjectList({
  snapshot,
  projects,
  queue,
  busyProjectIds,
  locale,
  onOpen,
  onShowCard,
  onReorderPinned,
  place,
  most = FIRST_ROWS,
  onlySome = false,
}: {
  snapshot: BoardSnapshot;
  /** In the order in which he sees them. The first ones get a row. */
  projects: readonly ProjectProfile[];
  queue: OwnerQueue;
  busyProjectIds: ReadonlySet<string>;
  locale: BoardLocale;
  onOpen: (projectId: string) => void;
  onShowCard: (key: string) => void;
  onReorderPinned: (projectIds: string[]) => void;
  /** What he left on this page. It keeps the project he opens here. */
  place: Place;
  most?: number;
  /** He searches: the others keep their places, so nothing can be moved among these. */
  onlySome?: boolean;
}) {
  const ar = locale === "ar";
  const atWork = useAtWork();
  const [dragged, setDragged] = useState<string | null>(null);
  const [target, setTarget] = useState<{ id: string; after: boolean } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  // Back from a project the keyboard goes on at its row, also when the card he had left has just taken it.
  useEffect(() => {
    const left = [...list.current!.children].find((row) => (row as HTMLElement).dataset.projectId === place.opened);
    delete place.opened;
    if (isFocusFree() || document.activeElement?.matches(".cc-owner-card")) {
      left?.querySelector<HTMLElement>(".cc-project-row")?.focus({ preventScroll: true });
    }
  }, []);
  const shown = projects.slice(0, most);
  const pinned = projects.filter((p) => p.pinned).map((p) => p.projectId);
  /** Among these he can move one without losing it from sight. */
  const movable = pinned.slice(0, most);

  const inLowerHalf = (e: DragEvent<HTMLElement>) => {
    const { top, height } = e.currentTarget.getBoundingClientRect();
    return e.clientY >= top + height / 2;
  };
  const endDrag = () => {
    setDragged(null);
    setTarget(null);
  };
  const dragging = (id: string) => ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      setDragged(id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!dragged || dragged === id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setTarget({ id, after: inLowerHalf(e) });
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      if (dragged && dragged !== id && pinned.includes(dragged)) onReorderPinned(moved(pinned, dragged, id, inLowerHalf(e)));
      endDrag();
    },
    onDragEnd: endDrag,
  });

  return (
    <ul ref={list} className="cc-home-list">
      {shown.map((project) => {
        const id = project.projectId;
        const { verifiedPct, doneTasks, totalTasks } = computeProjectProgress(id, snapshot.tasks, snapshot.subtasks);
        // 199 of 200 is not all of it.
        const stages = projectStages(snapshot, id);
        const pct = stages ? stagesPct(stages) : doneTasks < totalTasks ? Math.min(99, verifiedPct) : verifiedPct;
        const asks = waitingIn(queue, snapshot, id);
        const busy = busyProjectIds.has(id);
        // Beside what waits for him the line says only that somebody works there, or that all of it is stopped.
        const saysNow = asks.length === 0 || busy || project.pausedByOwner || project.status === "paused";
        const canMove = !onlySome && Boolean(project.pinned) && movable.length > 1;
        const side = target?.id === id ? (target.after ? " cc-drop-after" : " cc-drop-before") : "";
        return (
          <li
            key={id}
            className={`${dragged === id ? "cc-dragged" : ""}${side}`.trim() || undefined}
            data-project-id={id}
            data-pinned={project.pinned ? "true" : "false"}
            {...(canMove ? dragging(id) : {})}
          >
            <button
              type="button"
              className="cc-project-row"
              title={canMove ? (ar ? arabic`اسحبه لتغيير ترتيبه، أو اضغط Alt مع سهم أعلى أو أسفل` : "Drag it into another place, or press Alt with the up or down arrow") : undefined}
              aria-keyshortcuts={canMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
              onClick={() => onOpen((place.opened = id))}
              onKeyDown={(e) => {
                const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
                if (!canMove || !e.altKey || step === 0) return;
                e.preventDefault();
                const neighbor = movable[movable.indexOf(id) + step];
                if (neighbor) onReorderPinned(moved(pinned, id, neighbor, step === 1));
              }}
            >
              <ProjectAvatar projectId={id} name={project.name} size="md" />
              <span className="cc-project-row-text">
                <span className="cc-project-row-head">
                  <bdi className="cc-project-row-name">{project.name}</bdi>
                  {totalTasks > 0 ? (
                    <span className="cc-project-row-far">
                      <span className="cc-project-row-pct">{stages ? stagesInShort(stages, ar) : `${pct}%`}</span>
                      {stages ? null : <span>{doneOf(doneTasks, totalTasks, ar)}</span>}
                    </span>
                  ) : null}
                </span>
                {totalTasks > 0 ? (
                  // The number beside the name says it already.
                  <span aria-hidden="true">
                    <ThinBar pct={pct} label={ar ? arabic`إنجاز ${project.name}` : `Progress of ${project.name}`} />
                  </span>
                ) : null}
                {saysNow ? (
                  <span className="cc-project-row-now">
                    {projectNow(snapshot, project, queue, { busy, managerAtWork: atWork(project.gmThreadId) }, ar)}
                  </span>
                ) : null}
              </span>
              <Onward />
            </button>
            {asks.length > 0 ? (
              <div className="cc-project-row-foot">
                <button
                  type="button"
                  className="cc-project-row-waits"
                  aria-label={`${waitingText(asks.length, ar)} ${ar ? arabic`في` : "in"} ${isolated(project.name)}`}
                  onClick={() => onShowCard(asks[0]!.key)}
                >
                  {waitingText(asks.length, ar)}
                </button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
