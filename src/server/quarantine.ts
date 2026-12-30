import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { HIS_DECISIONS } from "../shared/owner-gates";
import { doOwnedPathsOverlap, type EscalationItem, type TaskItem } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { ensureProjectGmThread, startOrQueueTask } from "./orchestrator";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";
import type { QuarantineState } from "./task-start";
import { SEND_QUEUE_FULL_ERROR, enqueueSerializedThreadSendDetailed } from "./team-orchestrator";
import { listUsableModels } from "./unified-model-controller";

/** Without any news, a task that was set aside gets its next attempt after this time. */
export const QUARANTINE_RETRY_MS = 24 * 60 * 60_000;
/** The manager hears of it together with the researched options, at the latest after this time. */
export const QUARANTINE_RESEARCH_WAIT_MS = 10 * 60_000;

const repairsOf = (esc: EscalationItem | null) =>
  (esc?.attempts ?? []).filter((a) => a.action.startsWith("self_heal:"));

/** The number of the last automatic repair. It goes on counting after the repairs that reviews and checks asked for. */
export const countRepairs = (esc: EscalationItem): number =>
  Math.max(0, ...repairsOf(esc).map((a) => Number(a.action.slice("self_heal:".length)) || 0));

/** The task was given its new attempt and got no further: it is not repaired over and over, but set aside again. */
export function isQuarantineRetry(db: ExecutiveCenterDb, task: TaskItem): boolean {
  const state = db.getTaskStartState(task.id).quarantine;
  return state !== null && state.retrying && task.currentStepIndex <= state.stepIndex;
}

/** Sets a task aside whose automatic repairs did not work, so that the rest of the project goes on. */
export function setTaskAside(db: ExecutiveCenterDb, task: TaskItem, esc: EscalationItem): void {
  const say = sayInBoardLanguage(db);
  const again = isQuarantineRetry(db, task) ? db.getTaskStartState(task.id).quarantine : null;
  const repairs = countRepairs(esc);
  const outcome = again
    ? say("لم تنجح المحاولة الجديدة أيضًا.", "The new attempt did not work either.")
    : repairs === 0
      ? say("لم يتقدم العمل رغم التوجيه، فوُضعت المهمة جانبًا كي يستمر بقية المشروع.", "The work got no further in spite of the guidance, so the task was set aside and the rest of the project goes on.")
      : say(
          `لم تنجح ${repairs} محاولات إصلاح تلقائية، فوُضعت المهمة جانبًا كي يستمر بقية المشروع.`,
          `${repairs} automatic repairs did not work, so the task was set aside and the rest of the project goes on.`,
        );
  db.updateTask(
    task.id,
    {
      stage: "blocked",
      blockedKind: "morning_quarantine",
      blockedReason: `${outcome} ${say(
        "تُجرَّب مرة أخرى عندما يتغير ما يخصها، وإلا فمرة كل يوم.",
        "It is tried again when something about it changes, otherwise once a day.",
      )}`,
      activeThreadId: null,
      tournamentState: null,
      lastError: esc.obstacleSummary.slice(0, 300),
    },
    "owner",
  );
  db.updateTaskStartState(task.id, {
    quarantine: {
      at: Date.now(),
      stepIndex: task.currentStepIndex,
      escalationId: esc.id,
      // A model that comes and goes is worth one attempt, not one each time.
      models: [...new Set([...(again?.models ?? []), ...listUsableModels(db)])],
      managerTold: again?.managerTold ?? false,
      retrying: false,
    },
  });
}

/** What makes another attempt worth it since the task was set aside, in words for its next agent. */
function findNews(
  db: ExecutiveCenterDb,
  task: TaskItem,
  tasks: readonly TaskItem[],
  state: QuarantineState,
  now: number,
): string | null {
  const finished = tasks.find(
    (t) =>
      t.stage === "done" &&
      t.updatedAt > state.at &&
      ((task.dependsOn ?? []).includes(t.id) || doOwnedPathsOverlap(task.ownedPaths ?? [], t.ownedPaths ?? [])),
  );
  if (finished) return `${finished.id}, which this task builds on, was finished since`;
  const [answer] = db.listOwnerDirectives({ taskId: task.id, limit: 1 });
  if (answer && answer.createdAt > state.at) return "the owner has answered since";
  const model = listUsableModels(db, now).find((m) => !state.models.includes(m));
  if (model) return `the model ${model} can be used now`;
  return now - state.at >= QUARANTINE_RETRY_MS ? "a day has passed" : null;
}

const optionsOf = (esc: EscalationItem | null) =>
  (esc?.researchSolutions ?? []).map((s) => `${s.rank}. ${s.title}: ${s.plainSummary}`).join("\n");

/** Once: what was tried, what research found, and what the manager can do about it. */
async function tellManager(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  state: QuarantineState,
  now: number,
): Promise<void> {
  const esc = state.escalationId ? db.getEscalation(state.escalationId) : null;
  const options = optionsOf(esc);
  if (!options && now - state.at < QUARANTINE_RESEARCH_WAIT_MS) return;
  try {
    const gm = await ensureProjectGmThread(room, db, task.projectId);
    const sent = await enqueueSerializedThreadSendDetailed(
      room,
      gm.threadId,
      [
        `[TASK SET ASIDE] ${task.id}: its automatic repairs did not work. The rest of the project goes on without it.`,
        wrapUntrustedData(
          "problem",
          [
            task.title,
            `Problem: ${task.lastError ?? ""}`,
            `Tried: ${repairsOf(esc).map((a) => a.summary).join(" | ") || "-"}`,
            `Researched options: ${options || "none"}`,
          ].join("\n"),
          2400,
        ),
        "Do one of these:",
        "- Another approach: write it as a subtask with hq_manage_subtasks, then restart the task with hq_dispatch_task.",
        "- A split: add 2 or 3 small tasks that can each be checked on their own with hq_replan_project_scope, and restart this one when they are finished.",
        `- A real blocker that only the owner can remove (${HIS_DECISIONS}): ask once with hq_ask_owner_decision, ownerGate and this taskId.`,
        "Otherwise the board gives it one new attempt when something about it changes, or once a day. You are told once.",
      ].join("\n"),
    );
    if (sent.error === SEND_QUEUE_FULL_ERROR) return;
    // Any other failed send may have arrived, so it is not repeated.
    if (!sent.ok) room.log.warn(`The Project GM may not know that ${task.id} was set aside: ${sent.error}`);
  } catch (err) {
    room.log.warn(
      `Could not tell the Project GM that ${task.id} was set aside: ${redactSensitiveText(String(err)).slice(0, 200)}`,
    );
    return;
  }
  const latest = db.getTaskStartState(task.id).quarantine;
  if (latest) db.updateTaskStartState(task.id, { quarantine: { ...latest, managerTold: true } });
}

/**
 * Gives the project's set-aside tasks one new attempt when something about them changed, otherwise one a
 * day. Returns the tasks that got one.
 */
export async function retryQuarantinedTasks(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  now = Date.now(),
): Promise<string[]> {
  const retried: string[] = [];
  const tasks = db.listProjectTasks(projectId);
  for (const task of tasks) {
    if (task.stage !== "blocked" || task.blockedKind !== "morning_quarantine") continue;
    const record = db.getTaskStartState(task.id).quarantine;
    // Without a record it was set aside by an older version.
    const state: QuarantineState = record ?? {
      at: task.updatedAt,
      stepIndex: task.currentStepIndex,
      escalationId: db.getLatestResolvedEscalationForTask(task.id)?.id ?? null,
      models: listUsableModels(db, now),
      managerTold: false,
      retrying: false,
    };
    const news = findNews(db, task, tasks, state, now);
    if (!news) {
      if (!record) db.updateTaskStartState(task.id, { quarantine: state });
      if (!state.managerTold) await tellManager(room, db, task, state, now);
      continue;
    }

    const options = optionsOf(state.escalationId ? db.getEscalation(state.escalationId) : null);
    db.updateTaskStartState(task.id, { quarantine: { ...state, at: now, retrying: true } });
    db.updateTask(task.id, { autoRevisionCount: 0 }, "owner");
    try {
      await startOrQueueTask(room, db, task.id, {
        force: true,
        feedback: [
          `[ONE NEW ATTEMPT] The automatic repairs of this task did not work, so it was set aside. It is tried once more because ${news}.`,
          wrapUntrustedData(
            "problem",
            [`Problem: ${task.lastError ?? ""}`, options && `Researched options:\n${options}`].filter(Boolean).join("\n"),
            2400,
          ),
          "Check the present state of the project first, find the real cause, and do not repeat an approach that has failed. If it cannot be solved, say exactly what is missing with hq_worker_request_help.",
        ].join("\n"),
      });
      retried.push(task.id);
      db.logActivity({
        projectId,
        taskId: task.id,
        actorSeatId: "seat_gm",
        kind: "quarantine_retry",
        summary: sayInBoardLanguage(db)(
          `يحاول الفريق مرة أخرى في عمل كان قد وُضع جانباً: ${task.title}`,
          `The team tries once more at work that was put aside: ${task.title}`,
        ).slice(0, 320),
      });
    } catch (err) {
      // `at` was moved, so the next attempt waits for other news or the next day.
      room.log.warn(`New attempt of ${task.id} failed to start: ${redactSensitiveText(String(err)).slice(0, 240)}`);
    }
  }
  return retried;
}
