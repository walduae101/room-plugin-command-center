import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { heldKey } from "../shared/held-action";
import { isolated } from "../shared/isolated";
import type { LaterItem, OwnerQueueItem } from "../shared/owner-queue";
import { standsForObstacle } from "../shared/owner-waits";
import { signInTitle } from "../shared/sign-in";
import { ownerTime, plainTitle, taskName } from "../shared/ui-model";
import { sayInBoardLanguage, type Say } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { leaveAgreementToHim } from "./earlier-answers";
import { queueOf } from "./live-board";
import { tellProjectGm } from "./orchestrator";
import { holdPhoneAlert, waitsForOwner } from "./phone-push";
import { restsNow } from "./project-stop";
import { redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";

/**
 * The owner wants to see a matter again at this time; null brings it back now. A question that stands for what
 * its task is stuck on takes that obstacle with it: when the question goes, the obstacle is still put off.
 */
export function putOff(db: ExecutiveCenterDb, key: string, until: number | null): void {
  const { decisions, tasks } = db.getSnapshot();
  const card = decisions.find((d) => heldKey.answer(d.id) === key);
  const obstacle = card && standsForObstacle(card, tasks) ? db.findOpenEscalationByTask(card.taskId!) : null;
  db.postponeMatter(key, until);
  if (obstacle) db.postponeMatter(heldKey.solution(obstacle.id), until);
  // He has kept this decision for himself, also when its time has come.
  const work = tasks.find((task) => heldKey.review(task.id) === key);
  if (work && until !== null) leaveAgreementToHim(db, work);
}

/** What a matter asks of him, as he reads it without its card. */
function asksFor(item: OwnerQueueItem, say: Say): string {
  switch (item.kind) {
    case "decision":
      return item.card.prompt;
    case "interaction":
      return item.interaction.questions[0]?.prompt || item.interaction.title;
    case "takeover":
      return item.session.summary;
    case "escalation":
      return item.esc.plainSummary || item.esc.obstacleSummary;
    case "own_step":
      return item.steps[0] ? plainTitle(item.steps[0].title) : taskName(item.task);
    case "review":
      return say(`${isolated(taskName(item.task))}: بانتظار موافقتك`, `${isolated(taskName(item.task))}: waits for your approval`);
    case "sign_in":
      return say(signInTitle(item.signIn, true), signInTitle(item.signIn, false));
    default:
      return say(`${isolated(taskName(item.task))}: متوقفة حتى تقرر`, `${isolated(taskName(item.task))}: stopped until you decide`);
  }
}

/**
 * Tells the owner of what he has put off once its time has come, on the screen and, together with everything
 * else that waits for it, on his phone. What was settled meanwhile is not mentioned.
 */
export function bringBackPutOff(room: RoomPluginApi, db: ExecutiveCenterDb, now = Date.now()): void {
  const due = db.readPostponed().flatMap((m) => (m.until <= now && !m.back ? [m.key] : []));
  if (due.length === 0) return;
  db.markPostponed(due, "back");
  const say = sayInBoardLanguage(db);
  const { waiting } = queueOf(db, now);
  for (const item of waiting) {
    const about = { kind: "card", id: item.key } as const;
    if (!due.includes(item.key) || !waitsForOwner(db, about, now, waiting)) continue;
    const project = item.projectId ? db.getProject(item.projectId) : null;
    const projectName = project?.name ?? say("عام", "General");
    const kind = item.kind === "sign_in" ? "takeover" : item.kind;
    const isRequest = kind === "takeover" || kind === "interaction";
    const text = asksFor(item, say);
    sendScreenNotice(room, {
      key: item.key,
      kind: isRequest || kind === "escalation" ? kind : "approval",
      projectId: item.projectId,
      projectName,
      taskId: item.taskId,
      title: text.slice(0, 160),
      reason: say("ينتظرك الآن", "Waits for you now"),
      createdAt: now,
    });
    holdPhoneAlert(db, {
      category: isRequest ? kind : "escalation",
      about,
      threadId: project?.gmThreadId ?? null,
      title: projectName,
      text,
    });
  }
}

/**
 * What he pressed did not work, and he may have closed the board by then. If the matter still waits for him at the
 * next look of the watchdog, his phone says so.
 */
export function callBack(db: ExecutiveCenterDb, key: string, why: string | null): void {
  const item = queueOf(db).waiting.find((other) => other.key === key);
  if (!item) return;
  const say = sayInBoardLanguage(db);
  const project = item.projectId ? db.getProject(item.projectId) : null;
  holdPhoneAlert(db, {
    category: "escalation",
    about: { kind: "card", id: key },
    threadId: project?.gmThreadId ?? null,
    title: project?.name ?? say("عام", "General"),
    text: why ?? `${say("لم يُنفَّذ ما ضغطته", "What you pressed did not work")}: ${asksFor(item, say)}`,
  });
}

/** Tells the manager of a project once what the owner answers later, so that he goes on and does not ask again. */
export async function tellManagersOfPutOff(room: RoomPluginApi, db: ExecutiveCenterDb, now = Date.now()): Promise<void> {
  const untold = db.readPostponed().flatMap((m) => (m.until > now && !m.told ? [m.key] : []));
  if (untold.length === 0) return;
  const byProject = new Map<string | null, LaterItem[]>();
  for (const item of queueOf(db, now).later) {
    if (item.why !== "postponed" || !untold.includes(item.key)) continue;
    // Nobody is woken in a project that is stopped. Its manager hears of it when it goes on.
    if (item.projectId && restsNow(room, db, item.projectId)) continue;
    byProject.set(item.projectId, [...(byProject.get(item.projectId) ?? []), item]);
  }
  for (const [projectId, items] of byProject) {
    // First, because a message that seems lost may have arrived.
    db.markPostponed(items.map((item) => item.key), "told");
    if (!projectId || !db.getProject(projectId)?.gmThreadId) continue;
    await tellProjectGm(
      room,
      db,
      projectId,
      [
        "[THE OWNER ANSWERS LATER] He has put off what he was asked. He sees it again at the time given here:",
        ...items.map((item) => {
          const what = item.kind === "decision" ? `question ${item.id}` : item.kind === "escalation" ? `obstacle ${item.id}` : item.taskId ? `task ${item.taskId}` : "his sign-in";
          return `- ${what}, "${redactSensitiveText(asksFor(item, (_, en) => en)).slice(0, 200)}": ${ownerTime(item.until!, now, "en")}`;
        }),
        "Until then do not ask him again, do not remind him and do not answer in his name. What needs his answer goes on waiting. Go on with everything that can be done without it.",
      ].join("\n"),
    );
  }
}
