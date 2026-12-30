import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { heldKey } from "../shared/held-action";
import { makeId } from "../shared/ui-model";
import { findOwnerGate } from "../shared/owner-gates";
import {
  EXECUTIVE_SCOPE,
  MOST_ORDER_OUTCOME,
  MOST_ORDER_TITLE,
  orderMatter,
  type OrderWork,
  type OwnerOrder,
} from "../shared/owner-order";
import { looksLikePaperwork } from "../shared/paperwork";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { startOrQueueTask } from "./orchestrator";
import { recordAndSyncOwnerDirective } from "./owner-directives";
import { ownerHoldRefusal } from "./owner-hold";
import { insiderWords } from "./owner-question";
import { nobodyStarts } from "./project-stop";
import { redactError } from "./redaction";
import { findOpenDuplicate } from "./task-duplicates";
import { CODE_WORDS } from "./task-names";

/** What a manager hands in. The tool has checked the shape. */
export type ProposedOrder = {
  projectId?: string | null;
  title: string;
  outcome: string;
  ownerKeeps?: string;
  work?: Array<{
    taskId?: string;
    title?: string;
    targetOutcome?: string;
    description?: string;
    ownedPaths?: string[];
    after?: number[];
  }>;
  message?: string;
};

const westernDigits = (text: string) => text.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) & 15));
const oneLine = (text: string | undefined) => westernDigits(text ?? "").replace(/\s+/g, " ").trim();
/** Managers write "P0" for what is urgent. He has never heard of it. */
const PRIORITY_CODE = /(?<![\p{L}\p{N}])P[0-4](?![\p{L}\p{N}])/u;

/** What keeps him from understanding a line on the card. */
function unclear(text: string): string[] {
  const code = PRIORITY_CODE.exec(text)?.[0] ?? CODE_WORDS.exec(text)?.[0];
  return [...insiderWords(text), ...(code ? [`"${code}" is a word for specialists`] : [])];
}

const isStopped = (db: ExecutiveCenterDb, projectId: string): boolean => {
  const project = db.getProject(projectId);
  return !project || project.pausedByOwner || project.hidden || project.status === "paused";
};

/** Reads one proposal, or says in words for the manager why the owner does not get to see it. */
function readProposal(db: ExecutiveCenterDb, scope: string, raw: ProposedOrder): OwnerOrder | string {
  const title = oneLine(raw.title);
  const outcome = oneLine(raw.outcome);
  const ownerKeeps = oneLine(raw.ownerKeeps) || null;
  const message = westernDigits(raw.message ?? "").trim() || null;
  const about = `Order "${title.slice(0, 60)}"`;
  const wanted = raw.work ?? [];

  if (title.length > MOST_ORDER_TITLE) return `${about}: the title has ${title.length} characters, ${MOST_ORDER_TITLE} are the most.`;
  if (outcome.length > MOST_ORDER_OUTCOME) {
    return `${about}: outcome has ${outcome.length} characters, ${MOST_ORDER_OUTCOME} are the most.`;
  }
  if (wanted.length === 0 && !message) {
    return `${about}: name its work, or, when it is only a question or a request to you, the message that you get from him.`;
  }

  const projectId = scope === EXECUTIVE_SCOPE ? (raw.projectId ?? null) : scope;
  if (raw.projectId && raw.projectId !== projectId) return `${about}: you can only propose orders for your own project.`;
  const project = projectId ? db.getProject(projectId) : null;
  if (projectId && !project) return `${about}: there is no project ${projectId}. hq_portfolio_overview lists the ids.`;
  if (wanted.length > 0) {
    if (!project) return `${about}: projectId is required for an order with work.`;
    if (isStopped(db, project.projectId)) {
      return `PROJECT_STOPPED: the owner has stopped "${project.name}", and only he resumes it. Propose nothing that starts work there; tell him in your reply what would come first.`;
    }
  }

  const work: OrderWork[] = [];
  for (const [at, item] of wanted.entries()) {
    const place = `${about}, work ${at + 1}`;
    if (item.taskId) {
      const task = db.getTask(item.taskId);
      if (!task || task.projectId !== projectId) return `${place}: ${item.taskId} is no task of this project.`;
      if (task.ownerKind === "human") return `${place}: "${task.title}" is the owner's own step. Leave it out.`;
      if (task.stage === "doing" || task.stage === "review" || task.stage === "done") {
        return `${place}: "${task.title}" is ${task.stage === "done" ? "finished" : "under way"}, so there is nothing to start. Leave it out.`;
      }
      const held = ownerHoldRefusal(db, task.id);
      if (held) return held;
      if (work.some((other) => other.taskId === task.id)) return `${place}: "${task.title}" is in this order twice.`;
      work.push({ taskId: task.id, title: task.title, targetOutcome: "", description: "", ownedPaths: [], after: [] });
      continue;
    }
    const name = oneLine(item.title);
    const targetOutcome = oneLine(item.targetOutcome);
    if (!name || !targetOutcome) return `${place}: a new piece of work needs title and targetOutcome, an open task only its taskId.`;
    if (looksLikePaperwork(name)) return `${place}: "${name}" is about records. An order changes what users of the product get.`;
    const twin = findOpenDuplicate(db, projectId!, { title: name, ownedPaths: item.ownedPaths });
    if (twin) return `DUPLICATE_TASK: ${place} is already open as [${twin.id}] "${twin.title}". Give this taskId instead of a title.`;
    if (work.some((other) => other.title === name)) return `${place}: "${name}" is in this order twice.`;
    const after = [...new Set(item.after ?? [])].map((n) => n - 1);
    if (after.some((n) => n < 0 || n >= at)) return `${place}: after may only name earlier work of this list, counted from 1.`;
    work.push({
      taskId: null,
      title: name,
      targetOutcome,
      description: westernDigits(item.description ?? "").trim(),
      ownedPaths: item.ownedPaths ?? [],
      after,
    });
  }

  const names = work.filter((item) => !item.taskId).map((item) => item.title);
  // `ownerKeeps` names a gate on purpose.
  const gate = [title, ...names].find((text) => findOwnerGate(text, "name") !== "none") ??
    [outcome, ...work.map((item) => item.targetOutcome)].find((text) => findOwnerGate(text) !== "none");
  if (gate) {
    return `OWNER_GATE: ${about} would settle one of the owner's own decisions ("${gate.slice(0, 120)}"): money, a release to people outside, his keys and accounts, law or the final launch. Leave that step out, propose the work up to it, say in ownerKeeps what stays his decision, and ask it with hq_ask_owner_decision when the work is there.`;
  }
  const read = [title, outcome, ownerKeeps ?? "", ...names];
  const problems = [...new Set(read.flatMap(unclear))];
  if (problems.length > 0) {
    return `UNCLEAR: ${about} is read by the owner, who is no specialist: ${problems.join("; ")}. Say in everyday words what he gets.`;
  }
  if (db.getLocale() === "ar" && [title, outcome, ...names].some((text) => !/\p{Script=Arabic}/u.test(text))) {
    return `LANGUAGE: the owner reads Arabic. Write title, outcome and the names of new work of ${about} in Arabic.`;
  }
  const now = Date.now();
  return {
    id: makeId("order"),
    scope,
    projectId,
    title,
    outcome,
    ownerKeeps,
    work,
    message: work.length > 0 ? null : message,
    state: "proposed",
    changeAsked: false,
    createdAt: now,
    givenAt: null,
  };
}

/** Puts new proposals in place of the earlier ones in this chat. What he has just pressed stays. */
export function proposeOrders(
  db: ExecutiveCenterDb,
  scope: string,
  proposals: readonly ProposedOrder[],
): { refusal: string } | { refusal: null; orders: OwnerOrder[] } {
  const orders: OwnerOrder[] = [];
  for (const raw of proposals) {
    const read = readProposal(db, scope, raw);
    if (typeof read === "string") return { refusal: `${read} Nothing was shown to the owner.` };
    orders.push(read);
  }
  const pressed = new Set(db.listHeldActions().flatMap((held) => (held.state === "failed" ? [] : [held.key])));
  const others = db
    .listOwnerOrders()
    .filter((order) => order.scope !== scope || order.state !== "proposed" || pressed.has(heldKey.order(order.id)));
  db.saveOwnerOrders([...orders, ...others]);
  return { refusal: null, orders };
}

/** Another way to the same: what the same chat offers for the same project. An offer for another project is a matter of its own. */
const isAlternative = (order: OwnerOrder, other: OwnerOrder) =>
  other.id !== order.id && other.state === "proposed" && orderMatter(other) === orderMatter(order);

/** He puts an order away. With an offer its alternatives go too. Whatever has begun goes on. */
export function putOrderAway(db: ExecutiveCenterDb, id: string): void {
  const orders = db.listOwnerOrders();
  const away = orders.find((order) => order.id === id);
  if (!away) return;
  db.saveOwnerOrders(orders.filter((order) => order.id !== id && !(away.state === "proposed" && isAlternative(away, order))));
}

export const findOwnerOrder = (db: ExecutiveCenterDb, id: string): OwnerOrder | null =>
  db.listOwnerOrders().find((order) => order.id === id) ?? null;

export function updateOwnerOrder(db: ExecutiveCenterDb, id: string, patch: Partial<OwnerOrder>): void {
  db.saveOwnerOrders(db.listOwnerOrders().map((order) => (order.id === id ? { ...order, ...patch } : order)));
}

/**
 * Carries out what he ordered: creates the work that is new, tells the managers and starts it. It does not wait
 * for a manager to read a message. After a restart in between it goes on where it was cut off.
 */
export async function giveOrder(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  id: string,
  pressedAt: number,
  sendToManager: (scope: string, text: string) => Promise<unknown>,
): Promise<void> {
  const order = findOwnerOrder(db, id);
  if (!order || order.state === "given") return;

  if (order.work.length === 0) {
    // Before it is sent: a message that may have arrived must not go out again.
    putOrderAway(db, id);
    try {
      await sendToManager(order.scope, order.message ?? order.title);
    } catch (err) {
      db.saveOwnerOrders([order, ...db.listOwnerOrders()]);
      throw err;
    }
    return;
  }

  const projectId = order.projectId!;
  // The order never resumes a project: that he does himself.
  if (isStopped(db, projectId)) throw nobodyStarts(db, projectId);

  const taskIds = db.atOnce(() => {
    const work = [...order.work];
    for (const [at, item] of work.entries()) {
      if (item.taskId) continue;
      // Its manager may have created the same work since.
      const twin = findOpenDuplicate(db, projectId, item);
      const before = item.after.flatMap((n) => (work[n]?.taskId ? [work[n].taskId] : []));
      const { title, targetOutcome, description, ownedPaths } = item;
      const task =
        twin ?? db.createTask({ projectId, title, targetOutcome, description, ownedPaths, dependsOn: before, priority: 1 });
      work[at] = { ...item, taskId: task.id };
    }
    const kept = db.listOwnerOrders().filter((other) => !isAlternative(order, other));
    db.saveOwnerOrders(
      kept.map((other) => (other.id === id ? { ...other, work, state: "giving", givenAt: order.givenAt ?? pressedAt } : other)),
    );
    return work.flatMap((item) => (item.taskId ? [item.taskId] : []));
  });

  const tasks = taskIds.flatMap((taskId) => db.getTask(taskId) ?? []);
  await recordAndSyncOwnerDirective(room, db, {
    projectId,
    sourceKind: "owner_order",
    sourceId: id,
    actionKind: "give_order",
    summary: order.title,
    // The ids come first: a manager's stop looks here whether the owner has ordered the task.
    details: `Tasks: ${tasks.map((task) => task.id).join(", ")}. ${tasks.map((task) => `"${task.title.slice(0, 50)}"`).join(", ")}. What he gets: ${order.outcome}`,
  });

  let hisStart = true;
  let failure: unknown;
  let began = 0;
  for (const { id: taskId } of tasks) {
    const task = db.getTask(taskId);
    if (!task || task.stage === "done" || task.stage === "review" || task.stage === "doing") {
      began += 1;
      continue;
    }
    try {
      db.updateTaskStartState(taskId, { ownerStarted: true });
      // His click lets one agent begin at once. The others take the next free places, as the project allows.
      const started = await startOrQueueTask(room, db, taskId, hisStart ? { ownerExplicit: true } : { resumeStopped: true });
      began += 1;
      if (started.stage === "doing") hisStart = false;
    } catch (err) {
      failure ??= err;
      room.log.warn(`Ordered work did not start (${taskId}): ${redactError(err)}`);
    }
  }
  if (began === 0 && failure) throw failure;
  updateOwnerOrder(db, id, { state: "given" });
}

/** He wants the order otherwise: his words go to the manager who proposed it, and the order waits for the new one. */
export async function askOrderChange(
  db: ExecutiveCenterDb,
  id: string,
  words: string,
  sendToManager: (scope: string, text: string) => Promise<unknown>,
): Promise<void> {
  const order = findOwnerOrder(db, id);
  if (!order || order.state !== "proposed") return;
  const say = sayInBoardLanguage(db);
  db.rememberOwnerChatWords({ projectId: db.getProject(order.scope)?.projectId ?? null, words });
  await sendToManager(
    order.scope,
    say(`عدّل الأمر «${order.title}» ثم اعرضه عليّ من جديد: ${words}`, `Change the order "${order.title}" and propose it again: ${words}`),
  );
  updateOwnerOrder(db, id, { changeAsked: true });
}
