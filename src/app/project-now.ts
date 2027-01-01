import { localDayKey } from "../shared/local-day";
import { taskName } from "../shared/governance-policy";
import type { OwnerQueue } from "../shared/owner-queue";
import {
  classifyBlockedTaskHandling,
  getUnmetDependencies,
  isBudgetPause,
  isMergeStuck,
  ownerTime,
  pausedProjectLabel,
  type BoardSnapshot,
  type OvernightMissionState,
  type ProjectProfile,
  type TaskItem,
} from "../shared/ui-model";
import { managerIsBack, offerText, restsForHim, waitsForWhat } from "./project-work";
import { countOf, isolated } from "./ui";
import { arabic } from "../shared/arabic";

export const projectsText = (n: number, ar: boolean): string =>
  countOf(n, ar, {
    one: arabic`مشروع واحد`,
    two: arabic`مشروعين`,
    few: arabic`مشاريع`,
    many: arabic`مشروعاً`,
    hundred: arabic`مشروع`,
    en: ["project", "projects"],
  });

export { worksText } from "../shared/count-of";

/** The tasks an agent works on now, the latest news first. One that asked him for something it needs stands still until he acts. */
export function tasksAtWork(board: BoardSnapshot, queue: Pick<OwnerQueue, "waiting" | "later">): TaskItem[] {
  const rests = restsForHim(board, queue);
  return board.tasks.filter((t) => t.stage === "doing" && t.ownerKind === "agent" && !rests.has(t.id)).sort((a, b) => b.updatedAt - a.updatedAt);
}

type Chat = { id: string; projectId: string | null; status: string; isArchived: boolean; hasPendingInteraction?: boolean };

/** Somebody answers in this chat right now, as Cloudroom reports it. One that asks him something waits. */
export const isAtWork = (chat: Pick<Chat, "status" | "isArchived" | "hasPendingInteraction">): boolean =>
  !chat.isArchived && !chat.hasPendingInteraction && (chat.status === "active" || chat.status === "starting");

/** The projects somebody works on now: an agent, or a manager in a chat. */
export function busyProjects(board: BoardSnapshot, queue: Pick<OwnerQueue, "waiting" | "later">, chats: readonly Chat[]): Set<string> {
  const working = new Set(tasksAtWork(board, queue));
  const resting = new Set(board.tasks.flatMap((t) => (t.stage === "doing" && t.activeThreadId && !working.has(t) ? [t.activeThreadId] : [])));
  const managed = new Map(board.projects.flatMap((p) => (p.gmThreadId ? [[p.gmThreadId, p.projectId] as const] : [])));
  return new Set([
    ...[...working].map((t) => t.projectId),
    ...chats.flatMap((chat) => {
      const projectId = managed.get(chat.id) ?? chat.projectId;
      return projectId && isAtWork(chat) && !resting.has(chat.id) ? [projectId] : [];
    }),
    // Stopped, and somebody there is still finishing. Before anybody has looked, nobody is known to.
    ...(board.stopping ?? []).flatMap((stop) => (stop.projectId && stop.left ? [stop.projectId] : [])),
  ]);
}

/** Going on with it today spends more than the limit he set for the day. The server decides it the same way. */
export function isOverDayLimit(board: BoardSnapshot, project: ProjectProfile, now = Date.now()): boolean {
  if (isBudgetPause(project)) return true;
  const { hardPauseOnCap, dailyTokenLimit, resumedOn } = project.budgetPolicy ?? {};
  if (!hardPauseOnCap || !dailyTokenLimit || resumedOn === localDayKey(now)) return false;
  return (board.costSummaryByProject?.[project.projectId]?.budgetUsedPct ?? 0) >= 100;
}

const NOBODY_WORKS = { ar: arabic`لا يعمل فريقك الآن`, en: "Your team is not working right now" };

/** The time at which the night ends by itself. */
export function nightEnd({ wakeAt, wakeUpHour }: OvernightMissionState, ar: boolean): string {
  const at = wakeAt ?? new Date().setHours(wakeUpHour, 0, 0, 0);
  return ownerTime(at, at, ar ? "ar" : "en");
}

/** So long the first agents need to begin. Until then nobody works, and nothing is wrong. */
const NIGHT_BEGINS_IN_MS = 90_000;

/** One sentence about the night that runs. Null when somebody works only outside of it. */
export function nightNow(board: BoardSnapshot, busyProjectIds: ReadonlySet<string>, ar: boolean): string | null {
  const night = board.overnightMission!;
  const until = nightEnd(night, ar);
  const begins = Date.now() - (night.startedAt ?? 0) < NIGHT_BEGINS_IN_MS;
  if (!begins && !board.projects.some((p) => !p.hidden && !p.pausedByOwner && busyProjectIds.has(p.projectId))) {
    return ar ? arabic`${NOBODY_WORKS.ar}، والليل مستمر حتى ${until}.` : `${NOBODY_WORKS.en}. The night goes on until ${until}.`;
  }
  const n = board.projects.filter(
    (p) => night.projectIds.includes(p.projectId) && !p.hidden && !p.pausedByOwner && p.status !== "completed",
  ).length;
  if (n === 0) return null;
  return ar
    ? arabic`يعمل فريقك الليلة على ${projectsText(n, ar)} حتى ${until}.`
    : `Your team works on ${projectsText(n, ar)} tonight, until ${until}.`;
}

/** He has stopped it, and nobody has looked yet whether somebody is still at work there. */
const isStopping = (board: BoardSnapshot, { projectId }: ProjectProfile): boolean =>
  board.stopping?.some((stop) => stop.projectId === projectId && stop.left === null) ?? false;

/** One sentence about what happens in all his projects together. */
export function boardNow(board: BoardSnapshot, projects: readonly ProjectProfile[], busyProjectIds: ReadonlySet<string>, ar: boolean): string {
  const busy = projects.filter((p) => busyProjectIds.has(p.projectId));
  if (projects.every((p) => p.pausedByOwner)) {
    if (busy.length > 0 || projects.some((p) => isStopping(board, p))) {
      // He compares it with the number that stood there before his press: the projects at work that he had not
      // stopped earlier. In the night that was the number of its projects, whoever worked.
      const together = projects.some((p) => p.pauseReason === "all");
      const n = busy.filter((p) => !together || p.pauseReason === "all").length;
      if (n === 0 || board.overnightMission?.stopped) return ar ? arabic`يتوقف العمل الآن.` : "Work is stopping.";
      const left = ar ? projectsText(n, ar) : `${projectsText(n, ar)} ${n === 1 ? "is" : "are"}`;
      return ar ? arabic`يتوقف العمل الآن، بقي في ${left}.` : `Work is stopping, ${left} left.`;
    }
    if (projects.every(isBudgetPause)) {
      return ar ? arabic`العمل متوقف حتى الغد: نفدت ميزانية اليوم.` : "Work is stopped until tomorrow: today's budget is used up.";
    }
    if (board.overnightMission?.stopped) {
      return ar ? arabic`العمل متوقف، والليل متوقف معه حتى تستأنف.` : "Work is stopped, and the night with it, until you resume.";
    }
    return ar ? arabic`العمل متوقف.` : "Work is stopped.";
  }
  const tonight = board.overnightMission?.active ? nightNow(board, busyProjectIds, ar) : null;
  if (tonight) return tonight;
  const n = busy.filter((p) => !p.pausedByOwner).length;
  if (n === 0) return `${NOBODY_WORKS[ar ? "ar" : "en"]}.`;
  const running = countOf(n, ar, {
    one: arabic`مشروع واحد يعمل`,
    two: arabic`مشروعان يعملان`,
    few: arabic`مشاريع تعمل`,
    many: arabic`مشروعاً يعمل`,
    hundred: arabic`مشروع يعمل`,
    en: ["project is running", "projects are running"],
  });
  return ar ? arabic`${running} الآن.` : `${running}.`;
}

/** What the page of a project counts. A sign-in that several projects wait for stands on the page of each. */
export const waitingIn = (queue: Pick<OwnerQueue, "waiting">, board: Pick<BoardSnapshot, "tasks">, projectId: string) =>
  queue.waiting.filter(
    (item) =>
      item.projectId === projectId ||
      (item.kind === "sign_in" && item.projectId === null && board.tasks.some((t) => t.projectId === projectId && item.signIn.taskIds.includes(t.id))),
  );

/** Between his press on «استئناف» and the first agent that works. */
export const RESUMING = { ar: arabic`يستأنف فريقك العمل…`, en: "Your team is starting again…" };

/** How many matters wait for him, without a full stop. */
export const waitingText = (n: number, ar: boolean): string =>
  n === 0
    ? ar ? arabic`لا شيء ينتظرك` : "Nothing waits for you"
    : countOf(n, ar, {
        one: arabic`أمر واحد ينتظرك`,
        two: arabic`أمران ينتظرانك`,
        few: arabic`أمور تنتظرك`,
        many: arabic`أمراً ينتظرك`,
        hundred: arabic`أمر ينتظرك`,
        en: ["thing waits for you", "things wait for you"],
      });

/** Nothing is left to do there, and all that was done is in the project. */
function isFinished(project: ProjectProfile, tasks: readonly TaskItem[]): boolean {
  if (tasks.some((t) => t.stage === "done" && isMergeStuck(t.mergeStatus))) return false;
  return project.status === "completed" || (tasks.length > 0 && tasks.every((t) => t.stage === "done"));
}

/**
 * His pinned projects in the order he gave them, then those with work left, then the finished ones.
 * What happens in a project does not move it, so he finds it where it was.
 */
export function inHisOrder(projects: readonly ProjectProfile[], tasks: readonly TaskItem[]): ProjectProfile[] {
  const tasksOf = new Map<string, TaskItem[]>();
  for (const task of tasks) tasksOf.set(task.projectId, [...(tasksOf.get(task.projectId) ?? []), task]);
  const group = (p: ProjectProfile) => (p.pinned ? 0 : isFinished(p, tasksOf.get(p.projectId) ?? []) ? 2 : 1);
  const place = (p: ProjectProfile) => p.pinOrder ?? Number.MAX_SAFE_INTEGER;
  return projects
    .map((project) => ({ project, group: group(project) }))
    .sort((a, b) => a.group - b.group || (a.group === 0 ? place(a.project) - place(b.project) : 0))
    .map(({ project }) => project);
}

/** The work that has to come first, by name. */
function waitsForText(first: readonly TaskItem[], ar: boolean): string {
  const name = isolated(taskName(first[0]!));
  if (first[0]!.stage === "done") return ar ? arabic`ينتظر وصول ${name} إلى المشروع` : `Waits until ${name} is in the project`;
  if (first.length === 1) return ar ? arabic`ينتظر اكتمال ${name}` : `Waits for ${name} to finish`;
  const more = countOf(first.length - 1, ar, {
    one: arabic`عمل آخر`,
    two: arabic`عملين آخرين`,
    few: arabic`أعمال أخرى`,
    many: arabic`عملاً آخر`,
    hundred: arabic`عمل آخر`,
    en: ["more", "more"],
  });
  return ar ? arabic`ينتظر اكتمال ${name} و${more}` : `Waits for ${name} and ${more} to finish`;
}

/** The first sentence of what the server says. The rest of it stands on the page of the task. */
const firstSentence = (text: string) => text.split(/[.؛;](?:\s|$)/)[0]!;

/** Why work that could go on has no agent yet. Null when it only waits for the next look of the team. */
function whyNotStarted(task: TaskItem, byId: ReadonlyMap<string, TaskItem>, ar: boolean, now = Date.now()): string | null {
  const wait = task.startWait;
  if (!wait || wait.code === "paused") return null;
  switch (wait.code) {
    case "starting":
      return ar ? arabic`يبدأ الآن: ${isolated(taskName(task))}` : `Starts now: ${isolated(taskName(task))}`;
    case "waiting_tasks":
    case "path_busy": {
      const first = wait.taskIds.flatMap((id) => byId.get(id) ?? []);
      return first.length > 0 ? waitsForText(first, ar) : firstSentence(ar ? wait.ar : wait.en);
    }
    case "start_failed": {
      const next = wait.retryAt && wait.retryAt > now ? ownerTime(wait.retryAt, now, ar ? "ar" : "en") : null;
      if (ar) return next ? arabic`لم يبدأ العمل، والمحاولة التالية ${next}` : arabic`لم يبدأ العمل، ويحاول فريقك مرة أخرى`;
      return next ? `Work did not start. The next try is at ${next}` : "Work did not start. Your team tries again";
    }
    // The limit of the accounts and the memory: the server names which one it is, and until when.
    default:
      return firstSentence(ar ? wait.ar : wait.en);
  }
}

/** What did not go on with the others when he let all go on, with the reason that stands in its row. Null when all did. */
export function stayedStopped(board: BoardSnapshot, projects: readonly ProjectProfile[], ar: boolean): string | null {
  const stopped = projects.filter(
    (p) => (p.pausedByOwner || p.status === "paused") && !isFinished(p, board.tasks.filter((t) => t.projectId === p.projectId)),
  );
  if (stopped.length === 0) return null;
  const named = stopped.slice(0, 3).map((p) => `${isolated(p.name)} (${projectNow(board, p, { waiting: [], later: [] }, { busy: false, managerAtWork: false }, ar)})`);
  const more = countOf(stopped.length - named.length, ar, {
    one: arabic`مشروع آخر`,
    two: arabic`مشروعان آخران`,
    few: arabic`مشاريع أخرى`,
    many: arabic`مشروعاً آخر`,
    hundred: arabic`مشروع آخر`,
    en: ["more", "more"],
  });
  if (stopped.length > named.length) named.push(ar ? arabic`و${more}` : `and ${more}`);
  const names = named.join(ar ? arabic`، ` : ", ");
  return ar ? `${stopped.length === 1 ? arabic`بقي متوقفاً` : arabic`بقيت متوقفة`}: ${names}.` : `Still stopped: ${names}.`;
}

/**
 * One sentence about what happens in a project right now. What waits for him there is said before it.
 * `busy`: somebody works there. `managerAtWork`: its manager does.
 */
export function projectNow(
  board: BoardSnapshot,
  project: ProjectProfile,
  queue: Pick<OwnerQueue, "waiting" | "later">,
  { busy, managerAtWork }: { busy: boolean; managerAtWork: boolean },
  ar: boolean,
): string {
  const isHere = (item: { projectId: string | null }) => item.projectId === project.projectId;
  const tasks = board.tasks.filter(isHere);
  if (project.pausedByOwner || project.status === "paused") {
    // Its agents end one after the other.
    if (board.stopping?.some((stop) => stop.projectId === project.projectId && stop.stuck > 0)) {
      return ar ? arabic`بقي وكيل لم يتوقف. أعد تشغيل Cloudroom إن طال ذلك` : "An agent has not stopped yet. Restart Cloudroom if this goes on";
    }
    if (busy || isStopping(board, project)) return ar ? arabic`يتوقف الآن` : "Stops now";
    if (isFinished(project, tasks)) return ar ? arabic`اكتملت كل الأعمال` : "All work is finished";
    if (isBudgetPause(project)) return ar ? arabic`متوقف حتى الغد: نفدت ميزانية اليوم` : "Paused until tomorrow: today's budget is used up";
    // Its manager can pause it too.
    if (project.pausedByOwner && (project.pauseReason === "owner" || project.pauseReason === "all")) return ar ? arabic`أوقفته أنت` : "You stopped it";
    return pausedProjectLabel(project, ar);
  }
  const [current, ...others] = tasksAtWork(board, queue).filter(isHere);
  if (current) {
    const name = isolated(taskName(current));
    if (others.length === 0) return ar ? arabic`يعمل على: ${name}` : `Working on: ${name}`;
    const more = countOf(others.length, ar, {
      one: arabic`عمل آخر`,
      two: arabic`عملان آخران`,
      few: arabic`أعمال أخرى`,
      many: arabic`عملاً آخر`,
      hundred: arabic`عمل آخر`,
      en: ["more", "more"],
    });
    return ar ? arabic`يعمل على: ${name}، و${more}` : `Working on: ${name}, and ${more}`;
  }
  if (busy && !managerAtWork) return ar ? arabic`يعمل وكيل في إحدى محادثاته` : "An agent is working in one of its chats";
  const rests = restsForHim(board, queue);
  const inReview = tasks.some((t) => t.stage === "review" && !rests.has(t.id));
  const recovering = tasks.some(
    (task) => task.stage === "blocked" && classifyBlockedTaskHandling({ task, project, subtasks: board.subtasks }) === "gm_recovering",
  );
  if (recovering) {
    if (managerAtWork) return ar ? arabic`يحلّ المدير ما أوقف العمل` : "The manager is solving what stopped the work";
    return ar ? arabic`ينتظر أن يحلّ المدير ما أوقفه` : "Waits for the manager to solve what stopped it";
  }
  if (managerAtWork) {
    if (inReview) return ar ? arabic`يراجع المدير العمل` : "The manager reviews the work";
    return ar ? arabic`المدير يرتّب الخطوة التالية` : "The manager prepares the next step";
  }
  // Not "finished": he would look for it in his project and not find it.
  if (tasks.some((t) => t.stage === "done" && isMergeStuck(t.mergeStatus))) {
    return ar ? arabic`عمل مكتمل لم يصل إلى المشروع بعد` : "Finished work is not in the project yet";
  }
  if (isFinished(project, tasks)) return ar ? arabic`اكتملت كل الأعمال` : "All work is finished";
  if (tasks.length === 0) {
    if (project.intakeStatus === "studying") return ar ? arabic`يضع فريقك الخطة الآن` : "Your team is making the plan now";
    if (!project.ultimateGoal.trim()) return ar ? arabic`لم يُكتب هدفه بعد` : "Its goal is not written yet";
    return ar ? arabic`لا خطة له بعد` : "It has no plan yet";
  }

  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  const open = tasks
    .filter((t) => t.stage === "backlog" && t.ownerKind === "agent" && t.startWait?.code !== "held")
    .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  const next = open.find((t) => getUnmetDependencies(t, byId).length === 0);
  if (next?.startWait?.code === "owner_start") return offerText(next, board, ar);
  if (next) return whyNotStarted(next, byId, ar) ?? (ar ? arabic`التالي: ${isolated(taskName(next))}` : `Next: ${isolated(taskName(next))}`);
  if (inReview) return ar ? arabic`ينتظر مراجعة المدير` : "Waits for the manager's review";
  if (queue.later.some((item) => isHere(item) && item.why !== "rewriting")) return ar ? arabic`ينتظر ما أجّلته` : "Waits for what you put off";
  // Work of its own that has to come first rests as well, for one of the reasons below.
  const first = [...new Set(open.flatMap((t) => getUnmetDependencies(t, byId)))]
    .map((id) => byId.get(id)!)
    .filter((t) => t.stage === "done" || !isHere(t));
  if (first.length > 0) return waitsForText(first, ar);
  if (tasks.some((t) => t.stage === "blocked" && t.blockedKind === "morning_quarantine")) {
    return ar
      ? arabic`لم ينجح إصلاح عمل هنا. ألقِ نظرة عندما يتاح لك`
      : "Some work here could not be repaired. Worth a look when you have time";
  }
  if (waitingIn(queue, board, project.projectId).length > 0) return NOBODY_WORKS[ar ? "ar" : "en"];
  // The one that goes on first tells what the whole project waits for.
  const [held] = tasks.filter((t) => t.stage === "backlog" && t.startWait?.code === "held").sort((a, b) => (a.startWait!.retryAt ?? Infinity) - (b.startWait!.retryAt ?? Infinity));
  const what = held && waitsForWhat(held, ar);
  if (what) return what;
  const back = held && managerIsBack(held, ar);
  if (back) return ar ? arabic`بقية الأعمال مؤجّلة، ويعود إليها المدير ${back}` : `The rest of the work is on hold until ${back}`;
  return ar ? arabic`أجّل المدير بقية الأعمال` : "The manager put the rest of the work on hold";
}
