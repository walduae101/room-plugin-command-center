import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { whatDelays, type Delay } from "../shared/finish";
import type { BoardSnapshot } from "../shared/model";
import { HIS_DECISIONS, TEST_DEVICE_RULE_SHORT } from "../shared/owner-gates";
import { upToHim } from "../shared/rests-for-him";
import { managersReason, type ProjectProfile } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { queueOf } from "./live-board";
import { ensureProjectGmThread } from "./orchestrator";
import { restsNow } from "./project-stop";
import { redactSensitiveText } from "./redaction";
import { formatWorkWithoutStage, listWork, nameWork } from "./stage-links";
import { enqueueSerializedThreadSendDetailed } from "./team-orchestrator";
import { findNoModelReason } from "./unified-model-controller";

/** A manager is told after a day, and then once a day: each time opens a whole session. */
const DAY_MS = 24 * 60 * 60_000;
/** Nothing here changes from one minute to the next. */
const LOOK_EVERY_MS = 10 * 60_000;
const lookedAt = new WeakMap<ExecutiveCenterDb, Map<string, number>>();

const toldKey = (projectId: string) => `standing_work_told:${projectId}`;
/** When the manager was last told in this project, and of which task. */
function lastTold(db: ExecutiveCenterDb, projectId: string): { at: number; taskId: string } {
  const [at, taskId] = (db.getMeta(toldKey(projectId)) ?? "").split(" ");
  return { at: Number(at) || 0, taskId: taskId ?? "" };
}

function orderFor(project: ProjectProfile, { task, waiting, stands, openSince }: Delay, snap: BoardSnapshot, now: number): string {
  const reason = managersReason(task) || task.startWait?.en || "";
  return [
    `[WHAT HOLDS UP THE FINISH] Project: ${project.name} (${project.projectId})`,
    `${nameWork(task)} has been open for ${Math.floor((now - openSince) / 3_600_000)} hours although no other task is in its way. ${stands ? "Nobody works on it now." : "An agent or a review is on it now."}`,
    reason ? `Noted about it: ${reason.slice(0, 400)}` : "",
    ...(waiting.length > 0 ? [`Open work that cannot be finished before it (${waiting.length}):`, ...listWork(waiting)] : ["The project cannot end without it."]),
    "Settle it in this turn instead of waiting on. Take what fits:",
    "1. Free the work behind it that does not truly need it: hq_replan_project_scope, updateTasks, its taskId, and dependsOn with everything it still needs.",
    "2. Split it: what can be finished now becomes a task of its own that the others wait for. What only an event outside can bring becomes a later task that nothing else waits for.",
    `3. Prove it in another way that is as good. ${TEST_DEVICE_RULE_SHORT}`,
    "Never drop a check, a criterion or a limit that the owner has set, and never call something checked that was not. If an agent moves on well with it, free the work behind it and leave the agent alone.",
    `Ask the owner only when one of his own decisions is in the way (${HIS_DECISIONS}): one question with hq_ask_owner_decision, if he has not been asked yet.`,
    formatWorkWithoutStage(snap, project.projectId),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Orders the manager to settle what has held up the end of a project for more than a day. Work that was put off until
 * a time comes back by itself again and again, so nothing else speaks up about it: a whole project stood still behind
 * one such task for days, and in silence.
 */
export async function settleStandingWork(room: RoomPluginApi, db: ExecutiveCenterDb, projectId: string, now = Date.now()): Promise<boolean> {
  const project = db.getProject(projectId);
  if (!project || project.status !== "active" || project.pausedByOwner) return false;
  if (project.autonomyMode !== "autopilot_gated" && project.autonomyMode !== "full_autonomous") return false;
  const looked = lookedAt.get(db) ?? new Map<string, number>();
  lookedAt.set(db, looked);
  const told = lastTold(db, projectId);
  if (now - (looked.get(projectId) ?? 0) < LOOK_EVERY_MS || now - told.at < DAY_MS) return false;
  looked.set(projectId, now);
  // Without a model the manager cannot move either.
  if (restsNow(room, db, projectId) || findNoModelReason(db, now)) return false;
  const snap = db.getSnapshot();
  const delay = whatDelays(snap, project, upToHim(snap, queueOf(db, now)), now, DAY_MS);
  // Once he has freed the rest, the work may wait for its event outside: hearing of it again changes nothing.
  if (!delay || (delay.waiting.length === 0 && delay.task.id === told.taskId)) return false;
  try {
    const { threadId } = await ensureProjectGmThread(room, db, projectId);
    const sent = await enqueueSerializedThreadSendDetailed(room, threadId, orderFor(project, delay, snap, now), "auto");
    if (!sent.ok) throw new Error(sent.error ?? "unknown error");
  } catch (err) {
    room.log.warn(`The manager of ${projectId} did not hear of the work that stands still: ${redactSensitiveText(String(err)).slice(0, 200)}`);
    return false;
  }
  db.setMeta(toldKey(projectId), `${now} ${delay.task.id}`);
  db.logActivity({
    projectId,
    taskId: delay.task.id,
    actorSeatId: "seat_gm",
    kind: "standing_work_order",
    summary: sayInBoardLanguage(db)("طُلب من المدير أن يحلّ ما يؤخر نهاية المشروع.", "The manager was told to settle what holds up the finish of the project."),
  });
  return true;
}
