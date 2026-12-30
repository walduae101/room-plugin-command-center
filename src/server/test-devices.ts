import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TakeoverSession, TaskItem } from "../shared/model";
import { OWN_COMPUTER_RULE, TEST_DEVICE_RULE } from "../shared/owner-gates";
import { goesOnWithoutComputer } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { asksOnlyForTestDevice, insistsOnDevice } from "./device-request";
import { isExplicitlyStoppedTask, publishSnapshot, startOrQueueTask } from "./orchestrator";
import { hasOpenWork } from "./hand-back";
import { readAsRights, type Request, RIGHTS_RULE } from "./proof-of-rights";
import { redactSensitiveText } from "./redaction";
import { asksTheSame, isInHisHands, isOpenTakeover, resumeTaskFromTakeover } from "./takeover";
import { findTaskStartWait, loadStartBoard } from "./task-start";

const TRY_AGAIN_MS = 30 * 60_000;
/** Card -> when its agent was last told to go on. */
const toldAt = new BoundedMap<string, number>(200);

/** The words of the agent, without the line about the button that the board puts under them. */
const askedByAgent = (instructions: string) =>
  instructions.split(/\n|(?<=\.)\s/).filter((line) => !/استئناف الوكيل|resume agent/i.test(line)).join("\n");

/** Where all agents of a project share one folder, the next task may have gone on in it while this one waited. */
function isFolderInUse(db: ExecutiveCenterDb, task: TaskItem): boolean {
  const board = loadStartBoard(db, task.projectId);
  if (!board.sharedFolder) return false;
  const ownerSessionTaskIds = new Set([...board.ownerSessionTaskIds].filter((id) => id !== task.id));
  const wait = findTaskStartWait(db, task, { by: "owner" }, { ...board, ownerSessionTaskIds });
  return wait?.code === "path_busy" && wait.taskIds.some((id) => db.getTask(id)?.stage === "doing");
}

/** The card as it is now, if it still waits for the owner and nobody stopped its task or project. */
function readWaitingCard(db: ExecutiveCenterDb, id: string) {
  const card = db.getTakeoverSession(id);
  const forComputer = card?.kind === "computer_use_grant";
  if (!card || (forComputer ? !isOpenTakeover(card) : isInHisHands(db, card))) return null;
  const task = db.getTask(card.taskId);
  const project = db.getProject(card.projectId);
  if (!task || task.stage === "done" || isExplicitlyStoppedTask(task)) return null;
  if (project?.status !== "active" || project.pausedByOwner) return null;
  // He may have pressed its button this moment.
  if (forComputer && (!goesOnWithoutComputer(project) || db.isOwnerDeciding(task.id))) return null;
  return { card, task, forComputer };
}

/** The rules are read when they are sent: these files import each other, so they may not be there yet at the start. */
const GOES_ON = {
  computer: {
    kind: "went_on_without_computer",
    hint: () => `The owner has allowed nothing. If you have handed in this step already, end your turn with one sentence. ${OWN_COMPUTER_RULE}`,
    says: (title: string) => [`يكمل الوكيل بدون التحكم بجهازك في «${title}»`, `The agent goes on without controlling your computer in "${title}"`],
  },
  device: {
    kind: "went_on_without_device",
    hint: () => `Do not take it that the owner has touched the device: look yourself. If you have handed in this step already, end your turn with one sentence. ${TEST_DEVICE_RULE}`,
    says: (title: string) => [
      `لم يعد العمل ينتظر هاتفًا: يكمل الوكيل على جهاز آخر في «${title}»`,
      `Work no longer waits for a phone: the agent goes on with another device in "${title}"`,
    ],
  },
  rights: {
    kind: "rights_settled",
    hint: () => `The owner has said nothing. If you have handed in this step already, end your turn with one sentence. ${RIGHTS_RULE}`,
    says: (title: string) => [`الحقوق يحسمها الفريق: يكمل الوكيل العمل في «${title}»`, `Rights are the team's matter: the agent goes on in "${title}"`],
  },
} as const;

/** Closes the card that was judged and sends its agent on. False when it stays open: then it is looked at again later. */
async function sendOnWithout(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  { card, task }: NonNullable<ReturnType<typeof readWaitingCard>>,
  now: number,
  without: keyof typeof GOES_ON,
): Promise<boolean> {
  const { kind, hint, says } = GOES_ON[without];
  toldAt.set(card.id, now);
  try {
    const closed = await resumeTaskFromTakeover(room, db, {
      takeoverId: card.id,
      byBoard: { reason: `The board closed this request. ${hint()}`, card },
      fallbackRedispatch: async (taskId, feedback) => {
        await startOrQueueTask(room, db, taskId, { feedback, force: true, supersedeLive: true, respectExplicitStop: true });
      },
    });
    if (isOpenTakeover(closed)) {
      // He has it, or it asks something else by now: nobody was told anything.
      toldAt.delete(card.id);
      return false;
    }
  } catch (err) {
    room.log.warn(`${card.taskId} still waits for the owner (${without}): ${redactSensitiveText(String(err)).slice(0, 200)}`);
    return false;
  }
  const [ar, en] = says(task.title.slice(0, 120));
  db.logActivity({ projectId: card.projectId, taskId: card.taskId, actorSeatId: null, kind, summary: sayInBoardLanguage(db)(ar!, en!) });
  return true;
}

/**
 * Closes the cards that only ask the owner to unlock or connect a phone for a test: such a card kept its
 * task and everything after it waiting for as long as the phone lay in a drawer. The agent goes on with
 * another device. Agents cannot open such a card any more; this is for the ones from before. The same goes
 * for his own computer in full autonomy, also where he has pressed the button of the card.
 */
export async function goOnWithoutTestDevice(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  now = Date.now(),
): Promise<string[]> {
  const freed: string[] = [];
  for (const { id } of db.listTakeoverSessions(null, true)) {
    const waiting = readWaitingCard(db, id);
    if (!waiting || now - (toldAt.get(id) ?? 0) < TRY_AGAIN_MS) continue;
    if (!waiting.forComputer) {
      // A longer request was read whole before the card opened: what the card leaves out can be a code or a payment.
      if (waiting.card.kind !== "manual_override" || waiting.card.summary.endsWith("…")) continue;
      const asked = [askedByAgent(waiting.card.instructionsAr), waiting.card.summary];
      if (insistsOnDevice(db, waiting.task.id) || !(await asksOnlyForTestDevice(room, db, asked))) continue;
    }
    // While it was read, the owner may have taken the card or stopped the task or the project.
    const still = readWaitingCard(db, id);
    if (!still || isFolderInUse(db, still.task)) continue;
    const gone = await sendOnWithout(room, db, waiting, now, waiting.forComputer ? "computer" : "device");
    if (gone) freed.push(waiting.task.id);
  }
  return freed;
}

const UNREAD_KEY = "help_unread_for_rights";
type Unread = { request: Request; card: Pick<TakeoverSession, "kind" | "instructionsAr" | "summary"> };
/** Card -> what its agent has asked, and how it stood on the card. Kept in the data: until an AI can read it, the board may start again. */
const readUnread = (db: ExecutiveCenterDb): Record<string, Unread> => JSON.parse(db.getMeta(UNREAD_KEY) ?? "{}");

/**
 * Remembers a request for help that no AI has read, with all that was said: the card itself keeps no choices, and one
 * of them can be to buy a licence. `null` for one that was read, or is not to be: such a card stays with him.
 */
export function readHelpLater(db: ExecutiveCenterDb, card: Pick<TakeoverSession, "id"> & Unread["card"], request: Request | null): void {
  const { [card.id]: before, ...others } = readUnread(db);
  if (!before && !request) return;
  const clean = (texts: readonly string[] = []) => texts.map(redactSensitiveText);
  const newest = Object.entries(others).slice(-50);
  if (request) {
    const { kind, instructionsAr, summary } = card;
    const said = { about: clean(request.about), choices: clean(request.choices), context: clean(request.context) };
    newest.push([card.id, { request: said, card: { kind, instructionsAr, summary } }]);
  }
  db.setMeta(UNREAD_KEY, JSON.stringify(Object.fromEntries(newest)));
}

/** Tasks whose agent has asked about rights under the name of a sign-in: what they ask next is read before he sees it. */
const askedForRights = new BoundedMap<string, true>(200);
export const hasAskedForRights = (taskId: string): boolean => askedForRights.has(taskId);

/**
 * Closes the requests for help that ask him only about rights. Such a card opens while no AI can read it, or under
 * the name of a sign-in, which waits for no reader. One that was read is not looked at again.
 */
export async function goOnWithoutProof(room: RoomPluginApi, db: ExecutiveCenterDb, now = Date.now()): Promise<void> {
  for (const [id, unread] of Object.entries(readUnread(db))) {
    const card = db.getTakeoverSession(id);
    // A closed card opens again when its agent did not get the message, so its request is kept as long as the work.
    if (!card || !hasOpenWork(db, card.taskId)) readHelpLater(db, { id, ...unread.card }, null);
    const waiting = readWaitingCard(db, id);
    if (!waiting || !asksTheSame(waiting.card, unread.card) || now - (toldAt.get(id) ?? 0) < TRY_AGAIN_MS) continue;
    const isAboutRights = await readAsRights(room, db, unread.request, { isCard: true });
    // Its agent may have asked again meanwhile: in the same words, but with a price in a choice, which no card shows.
    if (isAboutRights === null || JSON.stringify(readUnread(db)[id]) !== JSON.stringify(unread)) continue;
    const still = readWaitingCard(db, id);
    if (!still || !asksTheSame(still.card, unread.card)) continue;
    if (!isAboutRights) {
      readHelpLater(db, waiting.card, null);
      continue;
    }
    if (isFolderInUse(db, still.task)) continue;
    if (await sendOnWithout(room, db, waiting, now, "rights")) askedForRights.set(waiting.task.id, true);
    publishSnapshot(room, db);
  }
}
