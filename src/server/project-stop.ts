import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { type BoardSnapshot, isBudgetPause } from "../shared/ui-model";
import { OwnerError, sayInBoardLanguage } from "./board-language";
import { type ExecutiveCenterDb, STOP_WANTED_KEY } from "./db";
import { listWorkingThreadIds } from "./missed-turns";
import {
  interruptTask,
  isChatAtWork,
  isWorking,
  publishSnapshot,
  retireWorker,
  stopThreadTree,
} from "./orchestrator";
import { redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";
import { enqueueSerializedThreadSendDetailed } from "./team-orchestrator";
import { isTeamChat } from "./workspaces";
import { readThreadOverview, type ThreadEntry, type ThreadOverview } from "./thread-overview";

/**
 * The owner pressed stop. His wish stays on the board until he goes on: whoever could not be stopped at that
 * moment, or works again since, is stopped by the check of each minute. A chat he writes in himself answers him.
 */
type Stop = {
  /** Chats still at work, with the tries so far and the time of the next one. */
  atWork: Record<string, { tries: number; next: number }>;
  /** Somebody has looked who is at work since he pressed. */
  looked: boolean;
  /** Managers and permanent agents whose turn was broken off. They hear when the work goes on. */
  cutOff: string[];
  /** Chats he wrote in since then. */
  his: string[];
  /** He was told that somebody does not stop. */
  told: boolean;
};

const NOTHING: Stop = { atWork: {}, looked: false, cutOff: [], his: [], told: false };

/** Those who serve all projects: the operations chat of the Executive GM and agents without a project. */
export const WHOLE_TEAM = "*";

/** When he stopped all projects together, until he goes on with them. */
const ALL_STOPPED_AT = "all_stopped_at";

export const noteStopOfAll = (db: ExecutiveCenterDb, stopped: boolean): void =>
  db.setMeta(ALL_STOPPED_AT, stopped ? String(Date.now()) : null);

/** He has stopped everything since he asked for something, so that waits with the rest until he goes on. */
export function hasStoppedAllSince(db: ExecutiveCenterDb, askedAt: number): boolean {
  const at = db.getMeta(ALL_STOPPED_AT);
  return at !== null && Number(at) >= askedAt;
}

const RETRY_MINUTES = [1, 2, 5, 15];
/** He hears about an agent that is still at work after so many tries. */
const TELL_AFTER_TRIES = 3;

function parseStop(json: string): Stop {
  try {
    return { ...NOTHING, ...(JSON.parse(json) as Partial<Stop>) };
  } catch {
    return NOTHING;
  }
}

function readStop(db: ExecutiveCenterDb, scope: string): Stop | null {
  const json = db.getMeta(STOP_WANTED_KEY + scope);
  return json === null ? null : parseStop(json);
}

const saveStop = (db: ExecutiveCenterDb, scope: string, stop: Stop): void =>
  db.setMeta(STOP_WANTED_KEY + scope, JSON.stringify(stop));

const listStops = (db: ExecutiveCenterDb): Map<string, Stop> =>
  new Map([...db.listMeta(STOP_WANTED_KEY)].map(([scope, json]) => [scope, parseStop(json)]));

/** Written before anything is stopped: a restart in the middle of it, or a stop that fails, loses nothing. */
export function rememberStop(db: ExecutiveCenterDb, scopes: readonly string[]): void {
  for (const scope of scopes) {
    saveStop(db, scope, { ...NOTHING, cutOff: readStop(db, scope)?.cutOff ?? [] });
  }
}

/** Who still works after a stop, for the page; `left` is null until somebody has looked. */
export function describeStops(db: ExecutiveCenterDb): NonNullable<BoardSnapshot["stopping"]> {
  return [...listStops(db)].flatMap(([scope, stop]) => {
    const tries = Object.values(stop.atWork).map((chat) => chat.tries);
    if (stop.looked && tries.length === 0) return [];
    return [
      {
        projectId: scope === WHOLE_TEAM ? null : scope,
        left: stop.looked ? tries.length : null,
        stuck: tries.filter((n) => n >= TELL_AFTER_TRIES).length,
      },
    ];
  });
}

/** He writes in this chat himself, so it answers him although the work is stopped. */
export function leaveToOwner(db: ExecutiveCenterDb, threadId: string): void {
  for (const [scope, stop] of listStops(db)) {
    if (stop.his.includes(threadId)) continue;
    const { [threadId]: _, ...atWork } = stop.atWork;
    saveStop(db, scope, { ...stop, atWork, his: [...stop.his, threadId] });
  }
}

/** His stop of this project ended the chat, or will: he has not asked for anything there since then. */
export function isToEnd(db: ExecutiveCenterDb, projectId: string, threadId: string): boolean {
  const stop = readStop(db, projectId);
  return stop !== null && !stop.his.includes(threadId);
}

/** The project of a manager or permanent agent; `WHOLE_TEAM` for one who serves all, null for any other chat. */
function scopeOfStanding(db: ExecutiveCenterDb, threadId: string): string | null {
  if (threadId === db.getExecutiveOpsThreadId()) return WHOLE_TEAM;
  const projectId = db.findProjectOfStandingChat(threadId);
  return projectId === undefined ? null : (projectId ?? WHOLE_TEAM);
}

/** Why nothing may start a turn in this chat: the project of its agent or manager, or all work, is stopped. */
export function findStopOf(db: ExecutiveCenterDb, threadId: string): { by: "owner" | "budget"; scope: string } | null {
  const scope = scopeOfStanding(db, threadId) ?? db.findTaskByThreadId(threadId)?.projectId;
  if (!scope) return null;
  if (scope === WHOLE_TEAM) return readStop(db, WHOLE_TEAM) && { by: "owner", scope };
  const project = db.getProject(scope);
  return project?.pausedByOwner ? { by: isBudgetPause(project) ? "budget" : "owner", scope } : null;
}

const asking = new WeakMap<RoomPluginApi, string[]>();

/** Runs what the owner asks for himself. Until it is done the project or chat `about` answers him, stopped or not. */
export async function forOwner<T>(room: RoomPluginApi, about: string, run: () => Promise<T>): Promise<T> {
  const open = asking.get(room) ?? [];
  asking.set(room, open);
  open.push(about);
  try {
    return await run();
  } finally {
    open.splice(open.indexOf(about), 1);
  }
}

/** He is asking for something in one of these projects or chats right now. */
export const isOwnerAsking = (room: RoomPluginApi, ...about: Array<string | null>): boolean =>
  about.some((id) => id !== null && (asking.get(room)?.includes(id) ?? false));

/** Nobody is woken in this project: it is stopped, and it is not he who asks for something there. */
export const restsNow = (room: RoomPluginApi, db: ExecutiveCenterDb, projectId: string): boolean =>
  db.getProject(projectId)?.pausedByOwner === true && !isOwnerAsking(room, projectId);

export const nobodyStarts = (db: ExecutiveCenterDb, projectId: string): OwnerError => {
  const project = db.getProject(projectId);
  const say = sayInBoardLanguage(db);
  return new OwnerError(
    project && isBudgetPause(project)
      ? say(
          "انتهت ميزانية اليوم لهذا المشروع، فلا يبدأ فيه أحد. استأنفه أو انتظر الغد.",
          "Today's budget of this project is used up, so nobody starts there. Resume it, or wait until tomorrow.",
        )
      : say(
          "هذا المشروع متوقف، فلا يبدأ فيه أحد حتى تستأنفه.",
          "This project is stopped. Nobody starts there until you resume it.",
        ),
  );
};

/** The chats the board knows of a project, besides those of finished tasks. */
function listChatsOf(db: ExecutiveCenterDb, scope: string): string[] {
  const seats = db.listAgentSeatThreads(scope === WHOLE_TEAM ? null : scope).map((seat) => seat.threadId);
  if (scope === WHOLE_TEAM) return [db.getExecutiveOpsThreadId(), ...seats].filter((id) => id !== null);
  const project = db.getProject(scope);
  return [
    project?.gmThreadId,
    project?.projectGmOpsThreadId,
    ...seats,
    ...db
      .listProjectTasks(scope)
      .filter((task) => task.stage !== "done")
      .flatMap((task) => [task.activeThreadId, ...listWorkingThreadIds(task)]),
    ...db.listMergeQueue(scope).map((merge) => merge.resolverThreadId),
    ...db.listEscalations({ projectId: scope, openOnly: true }).map((obstacle) => obstacle.researchThreadId),
  ].filter((id): id is string => Boolean(id));
}

/** `standing` is the manager or permanent agent whose turn, or whose helper, this is. */
type Working = { threadId: string; scope: string; standing: string | null };

/**
 * Who is at work in stopped projects. Whoever ends a chat ends its helpers too, so only the highest one that
 * works counts. Without the list of all chats, the ones the board knows are asked for one by one.
 */
async function findWorking(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  scopes: readonly string[],
  chats: ThreadOverview | null,
): Promise<Working[]> {
  const scopeOf = new Map<string, string | null>();
  for (const scope of scopes) {
    const stop = readStop(db, scope) ?? NOTHING;
    for (const id of [...Object.keys(stop.atWork), ...listChatsOf(db, scope)]) scopeOf.set(id, scope);
  }
  // Left alone: his own chats, and whoever still works for the other projects.
  const leave = [
    db.getGmThreadId(),
    ...(scopes.includes(WHOLE_TEAM) ? [] : listChatsOf(db, WHOLE_TEAM)),
    ...scopes.flatMap((scope) => readStop(db, scope)?.his ?? []),
  ];
  for (const id of leave) if (id) scopeOf.set(id, null);
  const standing = (id: string) => (scopeOfStanding(db, id) === null ? null : id);

  if (!chats) {
    const asked = await Promise.all(
      [...scopeOf].map(async ([threadId, scope]) =>
        scope !== null && (await isChatAtWork(room, threadId)) ? { threadId, scope, standing: standing(threadId) } : null,
      ),
    );
    return asked.filter((found) => found !== null);
  }

  const found = new Map<string, Working>();
  for (const chat of chats.values()) {
    if (!isWorking(chat)) continue;
    const path = new Set<ThreadEntry>();
    for (let up: ThreadEntry | undefined = chat; up && !path.has(up); up = chats.get(up.parentThreadId ?? "")) path.add(up);
    const line = [...path];
    const known = line.map((c) => {
      const scope = scopeOf.get(c.id);
      return scope === undefined && isTeamChat(room, c) && scopes.includes(c.projectId) ? c.projectId : scope;
    });
    const scope = known.find((s) => s !== undefined);
    if (!scope || known.includes(null)) continue;
    const top = line.filter(isWorking).at(-1)!;
    found.set(top.id, { threadId: top.id, scope, standing: line.map((c) => standing(c.id)).find(Boolean) ?? null });
  }
  return [...found.values()];
}

const endings = new WeakMap<RoomPluginApi, Set<string>>();

/** Tasks and chats that are being ended right now: a second press and the regular check leave them alone. */
export function endingNow(room: RoomPluginApi): Set<string> {
  const ending = endings.get(room) ?? new Set<string>();
  endings.set(room, ending);
  return ending;
}

/** Ends the agents of a task with `end` and notes which of them rest then. */
export async function endAgentsOf(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
  end: () => Promise<number>,
): Promise<number> {
  const task = db.getTask(taskId);
  const chats = task ? listWorkingThreadIds(task) : [];
  const ending = endingNow(room);
  for (const id of [taskId, ...chats]) ending.add(id);
  try {
    return await end();
  } finally {
    for (const id of [taskId, ...chats]) ending.delete(id);
    await Promise.all(chats.map((id) => noteEnd(room, db, { threadId: id, scope: task!.projectId, standing: null })));
  }
}

/** Ends whoever is at work in stopped projects, except what is being ended already. Returns how many it ended. */
export async function endEverybody(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  scopes: readonly string[],
  chats?: ThreadOverview | null,
  leave: readonly string[] = [],
): Promise<number> {
  const working = await findWorking(room, db, scopes, chats === undefined ? await readThreadOverview(room) : chats);
  const ending = endingNow(room);
  const now = Date.now();
  const due: Working[] = [];
  for (const scope of scopes) {
    const stop = readStop(db, scope);
    // He went on while the chats were read.
    if (!stop) continue;
    const here = working.filter((w) => w.scope === scope && !stop.his.includes(w.threadId));
    const atWork = Object.fromEntries(here.map((w) => [w.threadId, stop.atWork[w.threadId] ?? { tries: 0, next: 0 }]));
    const looked = { ...stop, atWork, looked: true };
    if (JSON.stringify(looked) !== JSON.stringify(stop)) {
      saveStop(db, scope, looked);
      publishSnapshot(room, db);
    }
    const longestWait = RETRY_MINUTES.at(-1)! * 60_000;
    due.push(
      ...here.filter(({ threadId }) => {
        const { next } = atWork[threadId]!;
        // A clock that was put back must not hold up the next try.
        return !ending.has(threadId) && !leave.includes(threadId) && (next <= now || next > now + longestWait);
      }),
    );
  }
  const ended = await Promise.allSettled(due.map((w) => endOne(room, db, w)));
  const failed = ended.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return ended.filter((result) => result.status === "fulfilled" && result.value).length;
}

async function endOne(room: RoomPluginApi, db: ExecutiveCenterDb, chat: Working): Promise<boolean> {
  const { threadId, scope } = chat;
  const ending = endingNow(room);
  // The list is some seconds old, and ending a chat that rests costs as much as ending an agent.
  const stillWorks = await isChatAtWork(room, threadId);
  if (stillWorks && !ending.has(threadId)) {
    ending.add(threadId);
    try {
      const task = db.listProjectTasks(scope).find((t) => listWorkingThreadIds(t).includes(threadId));
      if (task?.stage === "doing") await interruptTask(room, db, task.id);
      else if (task) await retireWorker(room, task.id, threadId);
      else await stopThreadTree(room, threadId);
    } finally {
      ending.delete(threadId);
    }
  }
  const rests = await noteEnd(room, db, stillWorks ? chat : { ...chat, standing: null });
  return stillWorks && rests;
}

/** Looks whether the chat rests now and writes it down. True when it does. */
async function noteEnd(room: RoomPluginApi, db: ExecutiveCenterDb, chat: Working): Promise<boolean> {
  const { threadId, scope, standing } = chat;
  const rests = !(await isChatAtWork(room, threadId));
  const stop = readStop(db, scope);
  if (!stop) {
    // He went on in the meantime.
    if (rests && standing && db.getProject(scope)?.pausedByOwner !== true) tellToGoOn(room, db, [standing]);
    return rests;
  }
  const { [threadId]: before, ...others } = stop.atWork;
  if (rests) {
    const cutOff = standing && !stop.cutOff.includes(standing) ? [...stop.cutOff, standing] : stop.cutOff;
    if (!before && cutOff === stop.cutOff) return true;
    saveStop(db, scope, { ...stop, atWork: others, cutOff });
  } else {
    if (stop.his.includes(threadId)) return false;
    const tries = (before?.tries ?? 0) + 1;
    const next = Date.now() + RETRY_MINUTES[Math.min(tries, RETRY_MINUTES.length) - 1]! * 60_000;
    const tell = !stop.told && tries >= TELL_AFTER_TRIES;
    saveStop(db, scope, { ...stop, atWork: { ...others, [threadId]: { tries, next } }, told: stop.told || tell });
    if (tell) tellOwner(room, db, scope);
  }
  publishSnapshot(room, db);
  return rests;
}

function tellOwner(room: RoomPluginApi, db: ExecutiveCenterDb, scope: string): void {
  const say = sayInBoardLanguage(db);
  const project = db.getProject(scope);
  const title = say("بقي وكيل لم يتوقف", "An agent has not stopped yet");
  const reason = say("أعد تشغيل Cloudroom إن طال ذلك.", "Restart Cloudroom if this goes on.");
  db.logActivity({
    projectId: project?.projectId ?? null,
    taskId: null,
    actorSeatId: null,
    kind: "stop_not_finished",
    summary: `${title}. ${reason}`,
  });
  sendScreenNotice(room, {
    key: null,
    kind: "escalation",
    projectId: project?.projectId ?? null,
    projectName: project?.name ?? "Executive Center",
    taskId: null,
    title,
    reason,
    createdAt: Date.now(),
  });
}

function tellToGoOn(room: RoomPluginApi, db: ExecutiveCenterDb, threadIds: readonly string[]): void {
  for (const threadId of threadIds) {
    if (scopeOfStanding(db, threadId) === null) continue;
    const text =
      "[WORK GOES ON] The owner had stopped all work here and has resumed it. That stop broke off your last turn. Check what you had finished, then go on from there. If nothing was open, do nothing and do not answer.";
    void enqueueSerializedThreadSendDetailed(room, threadId, text, "auto").then(
      (sent) => {
        if (!sent.ok) room.log.warn(`${threadId} may not know that the work goes on: ${sent.error ?? "unknown error"}`);
      },
      (err) => room.log.warn(`${threadId} may not know that the work goes on: ${redactSensitiveText(String(err)).slice(0, 200)}`),
    );
  }
}

/** The stop broke off a turn in this chat, and nobody has told it to go on yet. */
export const wasCutOff = (db: ExecutiveCenterDb, threadId: string | null): boolean =>
  threadId !== null && [...listStops(db).values()].some((stop) => stop.cutOff.includes(threadId));

/**
 * Where the work goes on the wish is over, and the managers and permanent agents it broke off hear of it.
 * `told` learns it another way.
 */
export function endStops(room: RoomPluginApi, db: ExecutiveCenterDb, told: string | null = null): void {
  const stops = listStops(db);
  if (stops.size === 0) return;
  const teamGoesOn = db.getSnapshot().projects.some((p) => !p.hidden && !p.pausedByOwner);
  for (const [scope, stop] of stops) {
    if (scope === WHOLE_TEAM ? !teamGoesOn : db.getProject(scope)?.pausedByOwner === true) continue;
    db.setMeta(STOP_WANTED_KEY + scope, null);
    tellToGoOn(room, db, stop.cutOff.filter((id) => id !== told));
  }
}

/** The check of each minute: ends whoever still works, or works again, where the owner stopped the work. */
export async function repeatStops(room: RoomPluginApi, db: ExecutiveCenterDb, chats: ThreadOverview | null): Promise<void> {
  endStops(room, db);
  const scopes = [...listStops(db).keys()];
  if (scopes.length > 0) await endEverybody(room, db, scopes, chats);
}
