import type { OwnerQueue, OwnerQueueItem } from "../shared/owner-queue";
import {
  classifyBlockedTaskHandling,
  decisionWaitsForOwner,
  getUnmetDependencies,
  isMergeStuck,
  ownerTime,
  plainTitle,
  taskName,
  type BoardSnapshot,
  type ProjectProfile,
  type TaskItem,
} from "../shared/ui-model";
import { isolated } from "../shared/isolated";
import { arabic } from "../shared/arabic";

type Board = Pick<BoardSnapshot, "tasks" | "subtasks" | "escalations">;

/** An agent works on beside a question that holds nothing up, and beside a step the owner does himself. */
const stopsAgent = (item: OwnerQueueItem) => item.kind !== "own_step" && (item.kind !== "decision" || decisionWaitsForOwner(item.card));

/**
 * All work that rests because of him: it waits for him, or he has put it off. The one answer to that question, so
 * that every page, row and chat says the same about who works.
 */
export function restsForHim(board: Pick<BoardSnapshot, "tasks">, { waiting, later }: Pick<OwnerQueue, "waiting" | "later">): ReadonlySet<string> {
  const doing = new Set(board.tasks.flatMap((t) => (t.stage === "doing" ? [t.id] : [])));
  // What he said about blocked work, or work that has not begun, stands in its own words.
  const putOff = later.filter(({ kind, why }) => why !== "rewriting" && kind !== "blocked" && kind !== "put_off");
  return new Set(
    [...waiting, ...putOff].flatMap((item) => {
      const tasks = item.kind === "sign_in" ? item.signIn.taskIds : item.taskId ? [item.taskId] : [];
      return stopsAgent(item) ? tasks : tasks.filter((id) => !doing.has(id));
    }),
  );
}

/** Where a piece of work stands, in one or two everyday words. The tone colors the dot beside them. */
export function workState(
  task: TaskItem,
  board: Board,
  project: ProjectProfile,
  asks: ReadonlySet<string>,
  ar: boolean,
  /** Without him at work it waits for him, and nobody does anything with it now. */
  managerAtWork = false,
): { text: string; tone: "running" | "asks" | "resting" | "done" | "stuck"; withManager?: true } {
  if (task.stage === "done") {
    return isMergeStuck(task.mergeStatus)
      ? { text: ar ? arabic`لم يصل إلى المشروع بعد` : "Not in the project yet", tone: "stuck" }
      : { text: ar ? arabic`أُنجز` : "Finished", tone: "done" };
  }
  if (asks.has(task.id) || task.ownerKind === "human") return { text: ar ? arabic`ينتظرك` : "Waits for you", tone: "asks" };
  const waitsForHelp = {
    text: managerAtWork ? (ar ? arabic`يحلّه المدير` : "The manager is solving it") : ar ? arabic`ينتظر المدير` : "Waits for the manager",
    tone: "resting",
    withManager: true,
  } as const;
  if (task.stage === "doing") {
    // The task keeps its stage while its agent has stopped and waits for the help it asked for.
    const asksForHelp = board.escalations.some((e) => e.taskId === task.id && (e.level === "project_gm" || e.level === "executive_gm"));
    return asksForHelp ? waitsForHelp : { text: ar ? arabic`يعمل الآن` : "Running", tone: "running" };
  }
  if (task.stage === "review") {
    return {
      text: managerAtWork ? (ar ? arabic`يراجعه المدير` : "The manager reviews it") : ar ? arabic`ينتظر مراجعة المدير` : "Waits for the manager's review",
      tone: "resting",
      withManager: true,
    };
  }
  if (task.stage === "blocked") {
    if (task.blockedKind === "owner_hold") return { text: ar ? arabic`أوقفته أنت` : "You stopped it", tone: "resting" };
    if (task.blockedKind === "morning_quarantine") return { text: ar ? arabic`لم ينجح إصلاحه` : "Could not be repaired", tone: "stuck" };
    const handling = classifyBlockedTaskHandling({ task, project, subtasks: board.subtasks });
    if (handling === "gm_recovering") return waitsForHelp;
    if (handling === "gm_waiting_hold") return { text: ar ? arabic`ينتظر عملاً آخر` : "Waits for other work", tone: "resting" };
    return { text: ar ? arabic`متوقف` : "Stopped", tone: "stuck" };
  }
  return { text: ar ? arabic`لم يبدأ` : "Not started", tone: "resting" };
}

/** Behind everything that starts by itself. */
const PUT_OFF = 1000;

/** What comes next, in the order in which it starts: what can start now, then what waits, after the work it waits for. */
export function nextWork(board: Board, projectId: string, asks: ReadonlySet<string>): TaskItem[] {
  const known = new Map(board.tasks.map((t) => [t.id, t]));
  const queued = board.tasks.filter((t) => t.projectId === projectId && t.stage === "backlog" && t.ownerKind === "agent" && !asks.has(t.id));
  const steps = new Map<TaskItem, number>();
  const stepOf = (t: TaskItem): number => {
    const kept = steps.get(t);
    if (kept !== undefined) return kept;
    // Two that wait for each other end here.
    steps.set(t, 0);
    const first = [...getUnmetDependencies(t, known), ...(t.startWait?.taskIds ?? [])].flatMap((id) => queued.find((other) => other.id === id) ?? []);
    const waits = t.startWait || getUnmetDependencies(t, known).length > 0;
    const step = (t.startWait?.code === "held" ? PUT_OFF : 0) + (waits ? 1 + Math.max(0, ...first.map(stepOf)) : 0);
    steps.set(t, step);
    return step;
  };
  return queued.sort((a, b) => stepOf(a) - stepOf(b) || a.priority - b.priority || a.createdAt - b.createdAt);
}

const named = (task: TaskItem) => isolated(taskName(task));

/** He is asked before every task in this project, and this one can start. Said where it is offered to him. */
export function offerText({ projectId }: TaskItem, board: Pick<Board, "tasks">, ar: boolean): string {
  const hasBegun = board.tasks.some((t) => t.projectId === projectId && t.ownerKind === "agent" && t.stage !== "backlog");
  if (hasBegun) return ar ? arabic`العمل التالي جاهز، ويبدأ بإذنك` : "The next task is ready and starts when you say so";
  return ar ? arabic`الخطة جاهزة، ويبدأ أول عمل بإذنك` : "The plan is ready, and its first task starts when you say so";
}

/** Why queued work has not started. Null when it is simply next. What a manager wrote about it stands in the details. */
export function whyNotYet(task: TaskItem, board: Board, ar: boolean, now = Date.now()): string | null {
  const wait = task.startWait;
  if (wait?.code === "held") {
    const until = wait.retryAt && wait.retryAt > now ? ownerTime(wait.retryAt, now, ar ? "ar" : "en") : null;
    if (until) return ar ? arabic`أجّله المدير، ويعود إليه ${until}` : `Put off by the manager until ${until}`;
    return ar ? arabic`أجّله المدير` : "Put off by the manager";
  }
  const known = new Map(board.tasks.map((t) => [t.id, t]));
  const first = known.get(getUnmetDependencies(task, known)[0] ?? wait?.taskIds[0] ?? "");
  if (first) return ar ? arabic`يبدأ بعد: ${named(first)}` : `Starts after: ${named(first)}`;
  if (wait?.code === "owner_start") return ar ? arabic`يبدأ بإذنك` : "Starts when you say so";
  return wait ? (ar ? wait.ar : wait.en) : null;
}

export type WorkGroup = { id: string; title: string | null; done: number; tasks: TaskItem[] };

/** The plan of a project: its stages in order, then what belongs to none. Open work stands before finished work. */
export function workGroups(board: Pick<BoardSnapshot, "tasks" | "milestones">, projectId: string): WorkGroup[] {
  const stages = board.milestones.filter((m) => m.projectId === projectId).sort((a, b) => a.orderIndex - b.orderIndex);
  const known = new Set(stages.map((m) => m.id));
  const rank: Record<TaskItem["stage"], number> = { doing: 0, review: 1, blocked: 2, backlog: 3, done: 4 };
  const tasks = board.tasks
    .filter((t) => t.projectId === projectId)
    .sort((a, b) =>
      rank[a.stage] - rank[b.stage] ||
      (a.stage === "done" ? b.updatedAt - a.updatedAt : a.priority - b.priority || a.createdAt - b.createdAt),
    );
  const group = (id: string, title: string | null, own: TaskItem[]): WorkGroup => ({
    id,
    title,
    done: own.filter((t) => t.stage === "done").length,
    tasks: own,
  });
  return [
    ...stages.map((m) => group(m.id, plainTitle(m.title), tasks.filter((t) => t.milestoneId === m.id))),
    group("", null, tasks.filter((t) => !t.milestoneId || !known.has(t.milestoneId))),
  ].filter((g) => g.tasks.length > 0);
}
