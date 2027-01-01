/** How far a project is from its goal, and what holds up its end. Free of zod: the page reads it. */
import { arabic } from "./arabic";
import { countOf, lengthOfTime, worksText } from "./count-of";
import { taskName } from "./governance-policy";
import { isolated } from "./isolated";
import { restsUntilAnswer } from "./owner-waits";
import { getUnmetDependencies, plainTitle, type BoardSnapshot, type MilestoneItem, type ProjectProfile, type TaskItem } from "./ui-model";

export type StageProgress = {
  total: number;
  done: number;
  /** The stage his team is in. Null when all are finished. */
  now: MilestoneItem | null;
  /** Its number, while the stages go one after the other. Null when a later one is finished already. */
  place: number | null;
  /** Open work that belongs to no stage. */
  loose: TaskItem[];
};

/**
 * The stages of a project on the way to its goal. The last ones, like the release, are few pieces of work but much of
 * the way: 134 of 137 tasks looked like the end while two of four stages were still to come. A stage counts only when
 * no work of it is open, whatever it is marked as. Null for a plan without stages: there the pieces of work are counted.
 */
export function projectStages(board: Pick<BoardSnapshot, "tasks" | "milestones">, projectId: string): StageProgress | null {
  const stages = board.milestones.filter((m) => m.projectId === projectId).sort((a, b) => a.orderIndex - b.orderIndex || a.createdAt - b.createdAt);
  if (stages.length < 2) return null;
  const known = new Set(stages.map((m) => m.id));
  const open = board.tasks.filter((t) => t.projectId === projectId && t.stage !== "done");
  const begun = new Set(board.tasks.flatMap((t) => t.milestoneId ?? []));
  const isOpen = (stage: MilestoneItem) => (begun.has(stage.id) ? open.some((t) => t.milestoneId === stage.id) : stage.status !== "done");
  const isMoving = (stage: MilestoneItem) => open.some((t) => t.milestoneId === stage.id && (t.stage === "doing" || t.stage === "review"));
  const left = stages.filter(isOpen);
  const done = stages.length - left.length;
  const inOrder = left.length > 0 && stages.indexOf(left[0]!) === done;
  return {
    total: stages.length,
    done,
    now: (inOrder ? left[0] : left.find(isMoving) ?? left[0]) ?? null,
    place: inOrder ? done + 1 : null,
    loose: open.filter((t) => !(t.milestoneId && known.has(t.milestoneId))),
  };
}

const leftText = (n: number, ar: boolean): string => (ar ? arabic`بقي ${worksText(n, ar)}` : `${worksText(n, ar)} left`);

const doneText = ({ done, total }: StageProgress, ar: boolean): string =>
  ar
    ? arabic`${countOf(done, ar, { one: arabic`مرحلة واحدة`, two: arabic`مرحلتان`, few: arabic`مراحل`, many: arabic`مرحلة`, en: ["", ""] })} من ${total}`
    : `${done} of ${total} stages`;

/** In a few words, beside the name of the project. */
export function stagesInShort(stages: StageProgress, ar: boolean): string {
  if (!stages.now) return stages.loose.length > 0 ? leftText(stages.loose.length, ar) : ar ? arabic`اكتملت كل المراحل` : "All stages finished";
  if (stages.place) return ar ? arabic`المرحلة ${stages.place} من ${stages.total}` : `Stage ${stages.place} of ${stages.total}`;
  return ar ? arabic`اكتملت ${doneText(stages, ar)}` : `${doneText(stages, ar)} finished`;
}

/** The same with the name of the stage. */
export function stagesInWords(stages: StageProgress, ar: boolean): string {
  const { now, place, loose } = stages;
  if (!now) {
    const all = ar ? arabic`اكتملت كل المراحل` : "All stages are finished";
    return loose.length > 0 ? (ar ? arabic`${all}، و${leftText(loose.length, ar)}` : `${all}, ${leftText(loose.length, ar)}`) : all;
  }
  const name = isolated(plainTitle(now.title));
  return place ? `${stagesInShort(stages, ar)}: ${name}` : `${stagesInShort(stages, ar)}. ${ar ? arabic`الآن` : "Now"}: ${name}`;
}

/** The finished stages in percent, for the line beside the words. */
export const stagesPct = ({ total, done, loose }: StageProgress): number => Math.min(loose.length > 0 ? 99 : 100, Math.round((done / total) * 100));

export type Delay = {
  task: TaskItem;
  /** The open work that cannot be finished before it, directly or behind other work. */
  waiting: TaskItem[];
  /** Nobody works on it. */
  stands: boolean;
  /** Since when nothing but itself holds it up. */
  openSince: number;
  /** What the owner reads: since when nobody has worked on it, or since when it is his team's turn. */
  since: number;
};

const HOUR = 60 * 60_000;
/** Shorter than this, work that nobody is on only waits for its turn. */
const STANDS_AFTER_MS = 6 * HOUR;
/** Work that a team is on holds the others up only after more than this. */
const LONG_WORK_MS = 24 * HOUR;

/** It rests by his word, or until he starts it. */
const waitsForHisWord = ({ startWait }: TaskItem): boolean =>
  startWait?.code === "owner_start" || startWait?.code === "owner_session" || startWait?.code === "paused" || restsUntilAnswer(startWait);

/**
 * The one piece of work that holds up the end of a project: nothing else is in its way, yet nobody is on it, or it
 * takes long while others wait for it. The one with the most work behind it. What is up to the owner (`his`) is not it:
 * his page asks him about that. `openFor`: only work that has been open for so long.
 */
export function whatDelays(
  board: Pick<BoardSnapshot, "tasks">,
  project: Pick<ProjectProfile, "projectId" | "status" | "pausedByOwner">,
  his: ReadonlySet<string>,
  now = Date.now(),
  openFor = 0,
): Delay | null {
  if (project.status !== "active" || project.pausedByOwner) return null;
  const known = new Map(board.tasks.map((t) => [t.id, t]));
  const open = board.tasks.filter((t) => t.projectId === project.projectId && t.stage !== "done");
  const behind = new Map<string, TaskItem[]>();
  for (const task of open) for (const id of getUnmetDependencies(task, known)) behind.set(id, [...(behind.get(id) ?? []), task]);
  const waitingFor = (first: TaskItem): TaskItem[] => {
    const found = new Set<TaskItem>();
    const next = [first];
    for (let task = next.pop(); task; task = next.pop()) {
      for (const later of behind.get(task.id) ?? []) {
        if (later === first || found.has(later)) continue;
        found.add(later);
        next.push(later);
      }
    }
    return [...found];
  };
  const [worst] = open
    .filter((t) => t.ownerKind === "agent" && !his.has(t.id) && !waitsForHisWord(t) && getUnmetDependencies(t, known).length === 0)
    .map((task): Delay => {
      const openSince = Math.max(task.createdAt, ...(task.dependsOn ?? []).map((id) => known.get(id)?.finishedAt ?? 0));
      const stands = task.stage === "backlog" || task.stage === "blocked";
      return { task, waiting: waitingFor(task), stands, openSince, since: stands ? Math.max(openSince, task.lastHeartbeatAt ?? 0) : openSince };
    })
    .filter(({ openSince, since, waiting, stands }) => {
      if (now - openSince < openFor) return false;
      return stands ? now - since >= STANDS_AFTER_MS : waiting.length > 0 && now - openSince >= LONG_WORK_MS;
    })
    .sort((a, b) => b.waiting.length - a.waiting.length || a.openSince - b.openSince);
  return worst ?? null;
}

/** What holds up the end, since when, and how much waits for it. Without a full stop. */
export function delayText({ task, waiting, stands, since }: Delay, now: number, ar: boolean): string {
  const name = isolated(taskName(task));
  const time = lengthOfTime(now - since, ar);
  const n = waiting.length;
  if (ar) {
    const state = stands ? arabic`واقف منذ ${time}` : arabic`يعمل عليه الفريق منذ ${time}`;
    return n === 0 ? arabic`${name}، ${state}` : arabic`${name}، ${state}، وينتظره ${worksText(n, ar)}`;
  }
  const state = stands ? `not moving for ${time}` : `your team has worked on it for ${time}`;
  return n === 0 ? `${name}, ${state}` : `${name}, ${state}, and ${worksText(n, ar)} ${n === 1 ? "waits" : "wait"} for it`;
}
