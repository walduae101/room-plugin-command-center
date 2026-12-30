import fs from "node:fs";
import { isolated } from "../shared/isolated";
import {
  type DecisionCard,
  DEFAULT_MAX_CONCURRENT_SWARMS,
  MAX_CONCURRENT_SWARMS_CAP,
  findPathClaimConflict,
  getUnmetDependencies,
  isBudgetPause,
  isMergeUnderWay,
  isWritingStep,
  makeId,
  taskName,
  type PathClaim,
  type PipelineStep,
  type ProjectProfile,
  type TaskItem,
  type TaskStartWait,
} from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { hasCommits } from "./git";
import { restsForOwner, restsUntilAnswer } from "../shared/owner-waits";
import { newAgentsMustWait } from "./machine-limit";
import { redactSensitiveText } from "./redaction";
import { listUsableModels } from "./unified-model-controller";
import { isOnHold, roundsOf } from "./visible-work";

/** Tasks that passed the start rules and whose agent is being created: they already use a slot and their files. */
export const startingTaskIds = new Set<string>();

/** Why a task rests that a manager stopped. Stored with the task, so the stop outlasts a restart of the plugin. */
const MANAGER_STOP = {
  ar: "أوقفها المدير، ولا تعود إلى العمل إلا إذا شغّلها هو أو المالك من جديد.",
  en: "Stopped by the manager. It goes on only when the manager or the owner starts it again.",
} as const;
export const managerStopReason = (ar: boolean): string => (ar ? MANAGER_STOP.ar : MANAGER_STOP.en);
const MANAGER_STOP_REASONS: ReadonlySet<string> = new Set([
  ...Object.values(MANAGER_STOP),
  // As earlier versions stored it.
  "أوقفها GM صراحةً؛ لا تُستأنف إلا بإعادة إطلاق صريحة من المالك أو GM.",
]);
/** threadId -> taskId for worker threads stopped explicitly (owner or GM). */
export const explicitlyStoppedThreads = new BoundedMap<string, string>(500);

/**
 * True while a task stays explicitly stopped: an owner stop (`owner_hold`), or a GM
 * stop (its stored reason, or its stopped thread is still the active one).
 * Explicit redispatch clears all of them.
 */
export function isExplicitlyStoppedTask(
  task:
    | Pick<TaskItem, "id" | "stage" | "blockedKind" | "blockedReason" | "activeThreadId">
    | null
    | undefined,
): boolean {
  if (!task || task.stage !== "blocked") return false;
  if (task.blockedKind === "owner_hold") return true;
  if (MANAGER_STOP_REASONS.has(task.blockedReason)) return true;
  return (
    task.activeThreadId !== null &&
    explicitlyStoppedThreads.get(task.activeThreadId) === task.id
  );
}

/** Instructions for the next agent that no agent has received yet. */
export type PendingFeedback = {
  id: string;
  text: string;
  /** A change request names the pipeline step that has to act on it; null = a note for the next start. */
  stepIndex: number | null;
  /** The running agent that already heard it while the step it is meant for has not started. */
  toldThreadId?: string;
};

/** A start sent to Cloudroom whose outcome is not settled yet. */
export type TaskStartRequest = {
  /** Passed to Cloudroom with the start, so its agent can be found again. */
  id: string;
  at: number;
  stepIndex: number;
  /** What the prompt of this start already contains. */
  feedbackIds: string[];
  /** Another agent does this work: if this one exists after all, it is stopped. */
  discard?: boolean;
};

/** A task that was set aside because its automatic repairs did not work (`morning_quarantine`). */
export type QuarantineState = {
  /** When it was set aside, or got its last new attempt. */
  at: number;
  /** The pipeline step it failed on. */
  stepIndex: number;
  escalationId: string | null;
  /** The models that could be used then: only another one is a reason to try again. */
  models: string[];
  managerTold: boolean;
  /** Its one new attempt has begun. */
  retrying: boolean;
};

/** What the board remembers about starting a task's agent, across plugin reloads. */
export type TaskStartState = {
  /** Failed starts in a row. */
  failures: number;
  /** The project manager knows that this task cannot start. */
  managerTold: boolean;
  /** The owner has started it himself. Where he is asked before every task, nobody else starts one. */
  ownerStarted: boolean;
  /** No automatic start before its `retryAt`, with the reason: a failed start, a time a manager chose, a moment to undo a choice. */
  retry: TaskStartWait | null;
  /** The models that could be used when the start found none it may take: only another one ends that wait early. */
  modelsThen: string[];
  /** The specialist of its project who does it. A check by somebody else in between does not take it from them. */
  specialistSeatId: string | null;
  /** The last agent that was started. */
  started: { threadId: string; at: number } | null;
  /** Turns in a row that ended without any work on this step. */
  emptyTurns: { stepIndex: number; count: number } | null;
  requests: TaskStartRequest[];
  feedback: PendingFeedback[];
  quarantine: QuarantineState | null;
};

/** Projects the host reported as "not a git repository"; only used while the folder cannot be read here. */
const nonGitProjectCache = new BoundedMap<string, number>(500, 15 * 60_000);

export function rememberNonGitProject(projectId: string): void {
  nonGitProjectCache.set(projectId, Date.now());
}

export function clearNonGitProjectCache(projectId?: string): void {
  if (projectId) nonGitProjectCache.delete(projectId);
  else nonGitProjectCache.clear();
}

/**
 * True when the project has no Git worktrees, so all its agents work in the same folder. A repository
 * without a commit has nothing yet that a worktree could start from.
 */
export function projectSharesOneFolder(db: ExecutiveCenterDb, projectId: string): boolean {
  const folder = db.getProject(projectId)?.sourcePath;
  try {
    if (folder && fs.existsSync(folder)) {
      const hasGit = hasCommits(folder);
      if (hasGit) nonGitProjectCache.delete(projectId);
      else rememberNonGitProject(projectId);
      return !hasGit;
    }
  } catch {
    // Unreadable folder: fall back to what the last start reported.
  }
  return nonGitProjectCache.has(projectId);
}

/** Everything the start rules need to know about one project, read once per decision. */
export type StartBoard = {
  project: ProjectProfile | null;
  /** In queue order. */
  tasks: readonly TaskItem[];
  taskById: ReadonlyMap<string, TaskItem>;
  /** Tasks the owner is working on in person right now. */
  ownerSessionTaskIds: ReadonlySet<string>;
  /**
   * Tasks that asked the owner for something a while ago and whose agent rests since. The owner may be
   * asleep: such a task gives the only folder of its project to the next one.
   */
  parkedTaskIds: ReadonlySet<string>;
  /** Finished tasks whose merge was held up only a moment ago, e.g. by unsaved edits in the project. */
  heldMergeTaskIds: ReadonlySet<string>;
  sharedFolder: boolean;
  /** Everything was finished and the owner has the question whether he accepts it. */
  waitsForFinalApproval: boolean;
  stepOf: (task: TaskItem, stepIndex?: number) => PipelineStep | null;
};

/** A held merge keeps its files this long. Then the next task starts and is told to merge the branch first. */
const HELD_MERGE_KEEPS_FILES_MS = 10 * 60_000;

export function loadStartBoard(
  db: ExecutiveCenterDb,
  projectId: string,
  now = Date.now(),
): StartBoard {
  const stepsByPipeline = new Map<string, readonly PipelineStep[]>();
  const tasks = db.listProjectTasks(projectId);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const sessions = db.listTakeoverSessions(projectId, true);
  return {
    project: db.getProject(projectId),
    tasks,
    taskById,
    ownerSessionTaskIds: new Set(sessions.map((s) => s.taskId)),
    parkedTaskIds: new Set(
      sessions
        .filter((s) => restsForOwner(s, taskById.get(s.taskId)?.lastHeartbeatAt, now))
        .map((s) => s.taskId),
    ),
    heldMergeTaskIds: new Set(
      db
        .listOpenMergeItems(projectId)
        .filter((m) => m.status === "waiting" && now - m.updatedAt < HELD_MERGE_KEEPS_FILES_MS)
        .map((m) => m.taskId),
    ),
    sharedFolder: projectSharesOneFolder(db, projectId),
    waitsForFinalApproval: db.getOpenFinalApproval(projectId) !== null,
    stepOf(task, stepIndex = task.currentStepIndex) {
      let steps = stepsByPipeline.get(task.pipelineTemplateId);
      if (!steps) {
        steps = (db.getPipeline(task.pipelineTemplateId) ?? db.getPipeline("pipe_standard"))?.steps ?? [];
        stepsByPipeline.set(task.pipelineTemplateId, steps);
      }
      return steps[stepIndex] ?? null;
    },
  };
}

export type TaskStartQuery = {
  /** Pipeline step the agent would work on (default: the task's current step). */
  stepIndex?: number;
  /**
   * Who wants the start. "owner": an explicit click, may go past the slot limit.
   * "gm": an explicit manager decision. "auto": the queue and every other automatic path.
   */
  by?: "owner" | "gm" | "auto";
  /** An automatic path that must also leave GM stops and holds alone (a revision request may lift them). */
  respectHolds?: boolean;
  /** Its agent runs or has just ended its turn, so the task keeps its work slot from step to step. */
  holdsSlot?: boolean;
  now?: number;
};

function claimOf(board: StartBoard, task: TaskItem, stepIndex?: number): PathClaim {
  return {
    ownedPaths: task.ownedPaths ?? [],
    writes: isWritingStep(board.stepOf(task, stepIndex)),
  };
}

/**
 * "running": an agent (or the owner) is changing files now. "unmerged": the work is finished but other
 * tasks do not see it yet. A blocked or queued task holds nothing, or two tasks could wait for each other;
 * nor does a merge that failed, because the task that repairs it needs the same files.
 */
function pathHold(board: StartBoard, task: TaskItem): "running" | "unmerged" | null {
  if (task.ownerKind !== "agent") return null;
  if (board.sharedFolder && board.parkedTaskIds.has(task.id) && !startingTaskIds.has(task.id)) return null;
  if (
    task.stage === "doing" ||
    startingTaskIds.has(task.id) ||
    board.ownerSessionTaskIds.has(task.id)
  ) {
    return "running";
  }
  if (board.sharedFolder) return null;
  if (task.stage === "review") return task.environmentId || task.branchName ? "unmerged" : null;
  return task.stage === "done" &&
    (isMergeUnderWay(task.mergeStatus) || board.heldMergeTaskIds.has(task.id))
    ? "unmerged"
    : null;
}

/** Work inside a sentence: the owner knows it by its everyday name, his teams read English and know its title. */
const nameIn = (db: ExecutiveCenterDb, language: "ar" | "en") => (task: TaskItem) =>
  isolated((db.getLocale() === language ? taskName(task) : task.title.trim()).slice(0, 60));

export function waitReason(
  code: TaskStartWait["code"],
  ar: string,
  en: string,
  extra?: Partial<TaskStartWait>,
): TaskStartWait {
  return { code, ar, en, taskIds: [], retryAt: null, asked: false, ...extra };
}

export function ownerSessionWait(): TaskStartWait {
  return waitReason(
    "owner_session",
    "بانتظار المالك؛ يكملها الوكيل بعد أن يعيد المالك الجلسة إليه",
    "Waiting for the owner; the agent continues after the owner hands the session back",
  );
}

function pausedWait(): TaskStartWait {
  return waitReason(
    "paused",
    "المشروع متوقف مؤقتاً؛ تبدأ المهمة بعد استئنافه",
    "The project is paused; the task starts after it is resumed",
  );
}

/** A stop or hold only an explicit decision lifts. */
export function findTaskHold(task: TaskItem, query: TaskStartQuery): TaskStartWait | null {
  const by = query.by ?? "auto";
  if (task.stage !== "blocked" || by === "owner") return null;
  if (task.blockedKind === "owner_hold") {
    return waitReason(
      "held",
      "أوقفها المالك؛ لا تبدأ إلا بإعادة تشغيل صريحة",
      "Stopped by the owner; it starts only after an explicit restart",
    );
  }
  if (by !== "auto") return null;
  const held =
    isExplicitlyStoppedTask(task) ||
    task.blockedKind === "gm_dependency_hold" ||
    task.blockedKind === "morning_quarantine";
  return query.respectHolds && held
    ? waitReason(
        "held",
        "أوقفها مدير المشروع؛ تبدأ عندما يقرر ذلك",
        "On hold by the project manager; it starts when the manager decides so",
      )
    : null;
}

/**
 * It rests for a look that he wants to choose later. No manager starts it: he does, or his choice. `card`: where he said
 * so. `asked`: the new pictures that are in front of him since, which he has not answered yet.
 */
export function findLookForLater(db: ExecutiveCenterDb, task: TaskItem): { wait: TaskStartWait; card: DecisionCard; asked: DecisionCard | null } | null {
  const { retry } = db.getTaskStartState(task.id);
  if (task.stage !== "backlog" || !retry || !restsUntilAnswer(retry)) return null;
  const waitsFor = db.getDecision(retry.questionId!);
  if (!waitsFor || waitsFor.designOptions.length === 0) return null;
  if (waitsFor.status === "answered") return isOnHold(db, waitsFor) ? { wait: retry, card: waitsFor, asked: null } : null;
  const newest = roundsOf(db, waitsFor).find((round) => round.status === "answered");
  return newest && isOnHold(db, newest) ? { wait: retry, card: newest, asked: waitsFor } : null;
}

/** Where he is asked before every task, one that never had an agent starts only by his own yes, whatever step a manager names. */
export function waitForOwnerStart(db: ExecutiveCenterDb, task: TaskItem, project: ProjectProfile | null): TaskStartWait | null {
  if (project?.autonomyMode !== "supervised" || (task.stage !== "backlog" && task.stage !== "blocked")) return null;
  const { ownerStarted, started } = db.getTaskStartState(task.id);
  if (ownerStarted || started) return null;
  return waitReason(
    "owner_start",
    "لا يبدأ إلا بإذنك: تُسأل هنا قبل كل عمل",
    "It starts only when the owner presses start on the board: here he is asked before every task",
  );
}

/**
 * The one answer to "may this task start now?". Null = yes; otherwise why not, in words the owner can
 * read. Every path that starts an agent asks here.
 */
export function findTaskStartWait(
  db: ExecutiveCenterDb,
  task: TaskItem,
  query: TaskStartQuery = {},
  board: StartBoard = loadStartBoard(db, task.projectId, query.now),
): TaskStartWait | null {
  const by = query.by ?? "auto";
  const [nameAr, nameEn] = [nameIn(db, "ar"), nameIn(db, "en")];
  const others = board.tasks.filter((t) => t.id !== task.id);

  const hold = findTaskHold(task, query);
  if (hold) return hold;
  if (board.ownerSessionTaskIds.has(task.id)) return ownerSessionWait();
  if (isBudgetPause(board.project) && !board.project?.hidden) {
    return waitReason(
      "paused",
      "نفدت ميزانية اليوم لهذا المشروع؛ تبدأ المهمة مع بداية يوم جديد أو عند رفع الحد",
      "Today's budget of this project is used up; the task starts with a new day or when the limit is raised",
    );
  }
  if (board.project?.pausedByOwner || board.project?.hidden || board.project?.status === "paused") return pausedWait();
  if (by !== "owner" && board.waitsForFinalApproval) {
    return waitReason(
      "held",
      "ينتظر المشروع اعتمادك النهائي؛ لا يبدأ عمل جديد قبل جوابك",
      "The project waits for your final approval; no new work starts before your answer",
    );
  }

  const unmet = getUnmetDependencies(task, board.taskById);
  if (unmet.length > 0) {
    const before = unmet.map((id) => board.taskById.get(id)!);
    const isDone = before.every((t) => t.stage === "done");
    const more = before.length - 2;
    const ar = before.slice(0, 2).map((t) => `«${nameAr(t)}»`).join(" و") + (more > 0 ? ` و${more} غيرها` : "");
    const en = before.slice(0, 2).map((t) => `"${nameEn(t)}"`).join(" and ") + (more > 0 ? ` and ${more} more` : "");
    return waitReason(
      "waiting_tasks",
      isDone ? `بانتظار وصول ${ar} إلى المشروع` : `بانتظار اكتمال ${ar}`,
      isDone ? `Waiting until ${en} ${before.length > 1 ? "are" : "is"} in the project` : `Waiting for ${en} to finish`,
      { taskIds: unmet },
    );
  }

  const claim = claimOf(board, task, query.stepIndex);
  for (const other of others) {
    const hold = pathHold(board, other);
    const conflict = hold && findPathClaimConflict(claim, claimOf(board, other), board.sharedFolder);
    if (!conflict) continue;
    const extra = { taskIds: [other.id], ...(conflict.path ? { path: conflict.path } : {}) };
    if (conflict.path === null) {
      return waitReason(
        "path_busy",
        `بانتظار «${nameAr(other)}»: يعمل كل الوكلاء هنا في مجلد واحد، فتعدّل الملفات مهمة واحدة في كل مرة`,
        `Waiting for "${nameEn(other)}": all agents share one folder here, so one task changes files at a time`,
        extra,
      );
    }
    return hold === "running"
      ? waitReason(
          "path_busy",
          `بانتظار «${nameAr(other)}»: تعدّل الآن الملفات نفسها`,
          `Waiting for "${nameEn(other)}": it is changing the same files now`,
          extra,
        )
      : waitReason(
          "path_busy",
          `بانتظار وصول «${nameAr(other)}» إلى المشروع: غيّرت الملفات نفسها`,
          `Waiting until "${nameEn(other)}" is in the project: it changed the same files`,
          extra,
        );
  }

  if (by === "auto") {
    const now = query.now ?? Date.now();
    const { retry, modelsThen } = db.getTaskStartState(task.id);
    // A model can come back earlier than announced: an early reset, a sign-in, a change of the owner's list.
    const modelIsBack =
      retry?.code === "provider_wait" && listUsableModels(db, now).some((m) => !modelsThen.includes(m));
    if (retry && restsUntilAnswer(retry)) return retry;
    if (retry?.retryAt && now < retry.retryAt && !modelIsBack) return retry;
  }

  const ownerStart = by === "owner" ? null : waitForOwnerStart(db, task, board.project);
  if (ownerStart) return ownerStart;

  if (!query.holdsSlot && newAgentsMustWait()) {
    return waitReason(
      "no_slot",
      "بانتظار الذاكرة: يستخدم الوكلاء كل ما سمحت به. تبدأ المهمة وحدها عندما يتوفر المزيد، أو ارفع الحد من الإعدادات",
      "Waiting for memory: the agents use all you allow. The task starts by itself when some is free, or raise the limit in Settings",
    );
  }

  if (by !== "owner" && !query.holdsSlot) {
    const cap = Math.max(
      1,
      Math.min(
        MAX_CONCURRENT_SWARMS_CAP,
        board.project?.maxConcurrentSwarms || DEFAULT_MAX_CONCURRENT_SWARMS,
      ),
    );
    const running = others.filter(
      (t) =>
        t.ownerKind === "agent" &&
        (t.stage === "doing" || startingTaskIds.has(t.id)) &&
        !board.ownerSessionTaskIds.has(t.id),
    ).length;
    if (running >= cap) {
      return waitReason(
        "no_slot",
        `بانتظار دورها: المهام العاملة الآن ${running} والحد ${cap}`,
        `Waiting for its turn: ${running} running now, the limit is ${cap}`,
      );
    }
  }
  return null;
}

/** A manager chose when this queued task goes on, and that moment has not come yet. */
export function isPutOff(task: TaskItem, now = Date.now()): boolean {
  return (
    task.stage === "backlog" &&
    task.startWait?.code === "held" &&
    (restsUntilAnswer(task.startWait) || (task.startWait.retryAt ?? 0) > now)
  );
}

/** Shows on a queued task why it has no agent yet; that somebody asked for the start is kept. */
export function recordStartWait(
  db: ExecutiveCenterDb,
  task: TaskItem,
  wait: TaskStartWait | null,
  asked = false,
): boolean {
  return db.setTaskStartWait(
    task.id,
    wait && { ...wait, asked: asked || wait.asked || Boolean(task.startWait?.asked) },
  );
}

const MAX_PENDING_FEEDBACK = 50;

/**
 * Stores instructions on the task until an agent has received them. What is said again moves to the
 * end, because the last word counts. Null when it stands there already.
 */
export function keepFeedback(
  db: ExecutiveCenterDb,
  taskId: string,
  text: string,
  stepIndex: number | null,
): string | null {
  const clean = redactSensitiveText(text).trim().slice(0, 8000);
  if (!clean) return null;
  const { feedback } = db.getTaskStartState(taskId);
  const isSame = (f: PendingFeedback) => f.text === clean && f.stepIndex === stepIndex;
  const last = feedback.at(-1);
  if (last && isSame(last)) return null;
  const id = makeId("fb");
  db.updateTaskStartState(taskId, {
    feedback: [...feedback.filter((f) => !isSame(f)), { id, text: clean, stepIndex }].slice(
      -MAX_PENDING_FEEDBACK,
    ),
  });
  return id;
}

export function dropFeedback(db: ExecutiveCenterDb, taskId: string, ids: readonly string[]): void {
  const { feedback } = db.getTaskStartState(taskId);
  db.updateTaskStartState(taskId, { feedback: feedback.filter((f) => !ids.includes(f.id)) });
}

/**
 * The waiting instructions that the task's agent `threadId` has not had yet. One that sends the task
 * back to an earlier step is not for this agent.
 */
export function unheardFeedback(
  db: ExecutiveCenterDb,
  task: Pick<TaskItem, "id" | "currentStepIndex">,
  threadId: string,
): PendingFeedback[] {
  return db
    .getTaskStartState(task.id)
    .feedback.filter(
      (f) =>
        f.toldThreadId !== threadId && (f.stepIndex === null || f.stepIndex >= task.currentStepIndex),
    );
}

/** The agent `threadId` has these instructions now. */
export function markFeedbackHeard(
  db: ExecutiveCenterDb,
  task: Pick<TaskItem, "id" | "currentStepIndex">,
  threadId: string,
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  db.updateTaskStartState(task.id, {
    // A change request for a later step also goes into the prompt of that step.
    feedback: db.getTaskStartState(task.id).feedback.flatMap((f) => {
      if (!ids.includes(f.id)) return [f];
      return f.stepIndex !== null && f.stepIndex > task.currentStepIndex
        ? [{ ...f, toldThreadId: threadId }]
        : [];
    }),
  });
}

/** The waiting instructions an agent on `stepIndex` has to act on. */
export function dueFeedback(state: TaskStartState, stepIndex: number): PendingFeedback[] {
  return state.feedback.filter((f) => f.stepIndex === null || f.stepIndex <= stepIndex);
}

export function joinFeedback(items: readonly PendingFeedback[]): string {
  return items.length === 1
    ? items[0]!.text
    : items.map((f, i) => `${i + 1}. ${f.text}`).join("\n\n");
}

/** The step the next agent starts on: an earlier one when a change request sends the task back. */
export function nextStartStep(task: TaskItem, state: Pick<TaskStartState, "feedback">): number {
  return state.feedback.reduce(
    (step, f) => (f.stepIndex === null ? step : Math.min(step, f.stepIndex)),
    task.currentStepIndex,
  );
}

/** The step that changes files; change requests go there. */
export function implementStepIndex(steps: readonly PipelineStep[]): number {
  return Math.max(
    0,
    steps.findIndex((s) => s.gate !== "owner" && /implement|build/i.test(s.name)),
  );
}

/** Pause after the 1st, 2nd, 3rd and every further failed start. */
export const START_RETRY_MINUTES = [1, 2, 5, 15] as const;

/**
 * Records a failed start and how long to wait. An error with its own words for the owner
 * (`ownerMessage`: no allowed model can start now) is not held against the task. It waits until the
 * error's `retryAt`; when nobody knows that moment (null), it looks again after the longest pause.
 */
export function noteFailedStart(
  db: ExecutiveCenterDb,
  taskId: string,
  error: unknown,
  cause: { ar: string; en: string },
  now = Date.now(),
): { wait: TaskStartWait; failures: number } {
  const known = (error ?? {}) as { retryAt?: unknown; ownerMessage?: { ar?: unknown; en?: unknown } };
  const until = typeof known.retryAt === "number" && Number.isFinite(known.retryAt) ? known.retryAt : null;
  const said = known.ownerMessage;
  const message =
    typeof said?.ar === "string" && typeof said.en === "string"
      ? { ar: said.ar.slice(0, 400), en: said.en.slice(0, 400) }
      : cause;
  const noModel = until !== null || message !== cause;
  const failures = db.getTaskStartState(taskId).failures + (noModel ? 0 : 1);
  const minutes = noModel
    ? START_RETRY_MINUTES.at(-1)!
    : START_RETRY_MINUTES[Math.min(failures, START_RETRY_MINUTES.length) - 1]!;
  const wait = waitReason(noModel ? "provider_wait" : "start_failed", message.ar, message.en, {
    retryAt: until === null ? now + minutes * 60_000 : Math.max(until, now + 60_000),
  });
  db.updateTaskStartState(taskId, {
    failures,
    retry: wait,
    modelsThen: noModel ? listUsableModels(db, now) : [],
  });
  return { wait, failures };
}
