import { randomUUID } from "node:crypto";
import {
  BOARD_ROW_KEYS,
  toFinishedTaskRow,
  type BoardChanges,
} from "../shared/live-board";
import { isHeldByOwner } from "../shared/governance-policy";
import type { BoardSnapshot, DecisionCard, EvidenceItem, SubtaskItem, TaskItem } from "../shared/model";
import { isMergeStuck, type ExecutionReceipt, type ProjectLesson } from "../shared/ui-model";
import { nightOnBoard } from "../shared/overnight-scope";
import { firstRoundOf, ownerQueue, type OwnerQueue } from "../shared/owner-queue";
import { getCachedCapabilities } from "./capability-registry";
import type { ExecutiveCenterDb } from "./db";
import { listCachedPendingInteractions } from "./interaction-bridge";
import { isBoardsOwnQuestion } from "./owner-question";
import { asHeChose } from "./pressed-settings";
import { describeStops } from "./project-stop";

/** So many of the newest finished tasks travel as they are, older ones in short form. */
const NEWEST_FINISHED = 20;
/** Settled questions stay on the board so long that a window sees them close. The ones that something still rests on stay longer. */
const NEWEST_SETTLED = 10;
/** The answer to a click may not take longer than the click: 400 KB with some room for the envelope. */
const CLICK_ANSWER_BYTES = 390_000;
/** What such an answer leaves out first when it is too big. A window gets it with the next changes. */
const SLOW_SECTIONS = [
  "finishedTasks",
  "projectLessons",
  "capabilities",
  "agentMessages",
  "projectMemories",
  "projectReferenceImages",
  "activity",
  "mergeQueue",
  "evidence",
  "subtasks",
] as const;

type Sections = Record<string, unknown>;

/** Same input object, same output object: rows that did not change are not worked on again. */
function once<I extends object, O>(make: (input: I) => O): (input: I) => O {
  const made = new WeakMap<I, O>();
  return (input) => {
    let output = made.get(input);
    if (output === undefined) {
      output = make(input);
      made.set(input, output);
    }
    return output;
  };
}

/** The details of an open task only count what its agent ran itself; those of a finished one read the complete row. */
const AGENTS_COMMAND: ExecutionReceipt["commands"][number] = { command: "", exitCode: null, durationMs: null, source: "thread" };
const receiptForWindow = (receipt: ExecutionReceipt, stage: TaskItem["stage"]): ExecutionReceipt => ({
  ...receipt,
  commands: receipt.commands.flatMap((c) => (c.source === "harness" ? [c] : stage === "done" ? [] : [AGENTS_COMMAND])),
});
/** No screen reads what is emptied here; the sheet of a task asks for the complete row. */
const taskForWindow = once(
  (task: TaskItem): TaskItem => ({
    ...task,
    description: task.ownerKind === "human" || task.stage === "review" ? task.description : "",
    approvalAuditNote: "",
    ownedPaths: [],
    handoffPackets: [],
    lastExecutionReceipt: task.lastExecutionReceipt && receiptForWindow(task.lastExecutionReceipt, task.stage),
  }),
);
const finishedRow = once(toFinishedTaskRow);
const lessonForWindow = once((l: ProjectLesson): ProjectLesson => ({ ...l, scopePaths: [] }));
const subtaskForWindow = once((s: SubtaskItem): SubtaskItem => ({ ...s, evidenceSummary: "" }));
/** Only a task in review shows its proof, and a finished one its pictures. */
const evidenceTitle = once((e: EvidenceItem): EvidenceItem => ({
  ...e,
  summary: e.summary.slice(0, 120),
  attachments: [],
  highlights: [],
  caveats: [],
}));
const firstImage = once((e: EvidenceItem): EvidenceItem => ({
  ...evidenceTitle(e),
  attachments: e.attachments.filter((a) => a.kind === "image" && a.path).slice(0, 1),
}));

function trimBoard(db: ExecutiveCenterDb, board: BoardSnapshot): BoardSnapshot {
  const finished = board.tasks
    .filter((t) => t.stage === "done")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const older = new Set(finished.slice(NEWEST_FINISHED));
  const stageOf = new Map(board.tasks.map((t) => [t.id, t.stage]));
  const olderIds = new Set([...older].map((t) => t.id));
  const evidence = board.evidence.map((e) => {
    const stage = stageOf.get(e.taskId);
    return stage === "review" ? e : stage === "done" ? firstImage(e) : evidenceTitle(e);
  });
  let settledQuestions = 0;
  let settledDecisions = 0;
  const { projects, chosenForAll, overnightMission } = asHeChose(db, board);
  const held = new Set(board.tasks.filter(isHeldByOwner).map((t) => t.id));
  const waitedFor = new Set(board.tasks.map((t) => t.startWait?.questionId));
  /** The looks that he wants to choose later. What he has chosen since on other pictures of the same screen says that it is over. */
  const looksForLater = new Set(board.decisions.flatMap((d) => (d.pressed?.meant === "wait" && d.designOptions.length > 0 ? [firstRoundOf(d)] : [])));
  /** Something waits because of this answer. Without it on the board he has no way back to it. */
  const isInForce = (d: DecisionCard) =>
    d.pressed?.meant === "wait" || waitedFor.has(d.id) || (d.taskId !== null && held.has(d.taskId)) || looksForLater.has(firstRoundOf(d));
  return {
    ...board,
    projects,
    chosenForAll,
    tasks: board.tasks.filter((t) => !older.has(t)).map(taskForWindow),
    finishedTasks: [...older].map(finishedRow),
    subtasks: board.subtasks.filter((s) => !olderIds.has(s.taskId)).map(subtaskForWindow),
    evidence,
    escalations: board.escalations.flatMap((e) =>
      e.level !== "resolved"
        ? [e]
        : ++settledQuestions <= NEWEST_SETTLED
          ? [{ ...e, rawDetails: "", attempts: [], researchSolutions: [] }]
          : [],
    ),
    decisions: board.decisions.flatMap((d) =>
      d.status === "open" || isInForce(d) || ++settledDecisions <= NEWEST_SETTLED
        ? [isBoardsOwnQuestion(db, d) ? { ...d, askedByBoard: true } : d]
        : [],
    ),
    mergeQueue: (board.mergeQueue ?? []).filter((m) => isMergeStuck(m.status)),
    projectLessons: (board.projectLessons ?? []).map(lessonForWindow),
    overnightMission: nightOnBoard(overnightMission, projects),
    leftOut: [],
  };
}

/** Remembers for every section and row in which step of the board it changed last. */
class BoardFeed {
  private readonly start = randomUUID().slice(0, 8);
  private step = 0;
  private readonly sections = new Map<
    string,
    { value: unknown; changedAt: number; rows: Map<string, { row: unknown; changedAt: number }> | null }
  >();

  /** Puts the version into the board and, where nothing changed, the objects it already had. */
  take(board: Sections): void {
    const step = this.step + 1;
    for (const [name, value] of Object.entries(board)) {
      if (name === "updatedAt" || name === "leftOut") continue;
      const last = this.sections.get(name);
      if (last && last.value === value) continue;
      const keyField = BOARD_ROW_KEYS[name];
      if (!keyField || !Array.isArray(value)) {
        if (last && isSame(last.value, value)) {
          board[name] = last.value;
        } else {
          this.sections.set(name, { value, changedAt: step, rows: null });
          this.step = step;
        }
        continue;
      }
      const rows = new Map<string, { row: unknown; changedAt: number }>();
      let same = last?.rows?.size === value.length;
      const lastKeys = last?.rows?.keys();
      for (const row of value as Sections[]) {
        const key = String(row[keyField]);
        const known = last?.rows?.get(key);
        const kept = known && isSame(known.row, row);
        rows.set(key, kept ? known : { row, changedAt: step });
        if (!kept || lastKeys?.next().value !== key) same = false;
      }
      if (last && same) {
        board[name] = last.value;
        continue;
      }
      board[name] = [...rows.values()].map((r) => r.row);
      this.sections.set(name, { value: board[name], changedAt: step, rows });
      this.step = step;
    }
    board.version = `${this.start}.${this.step}`;
  }

  /** Everything when the window's version is not one of this start of the plugin. */
  since(version: string | null): BoardChanges {
    const [start, number] = (version ?? "").split(".");
    const seen = Number(number);
    const from = start === this.start && Number.isInteger(seen) && seen <= this.step ? seen : -1;
    const changes: BoardChanges = {
      version: `${this.start}.${this.step}`,
      sections: [],
      order: {},
      board: {},
    };
    const board = changes.board as Sections;
    for (const [name, section] of this.sections) {
      if (section.changedAt <= from) continue;
      changes.sections.push(name);
      if (!section.rows || from < 0) {
        board[name] = section.value;
        continue;
      }
      changes.order[name] = [...section.rows.keys()];
      board[name] = [...section.rows.values()].filter((r) => r.changedAt > from).map((r) => r.row);
    }
    return changes;
  }
}

function isSame(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === "object" && JSON.stringify(a) === JSON.stringify(b));
}

const feeds = new WeakMap<ExecutiveCenterDb, BoardFeed>();
const trimmed = new WeakMap<readonly TaskItem[], BoardSnapshot>();

function readLiveBoard(db: ExecutiveCenterDb): { board: BoardSnapshot; feed: BoardFeed } {
  const read = db.getSnapshot();
  // An unchanged board comes with the same list of tasks.
  let live = trimmed.get(read.tasks);
  if (!live) {
    live = trimBoard(db, read);
    trimmed.set(read.tasks, live);
  }
  const board: BoardSnapshot = {
    ...live,
    capabilities: getCachedCapabilities(),
    pendingInteractions: listCachedPendingInteractions(),
    stopping: describeStops(db),
    updatedAt: read.updatedAt,
  };
  let feed = feeds.get(db);
  if (!feed) {
    feed = new BoardFeed();
    feeds.set(db, feed);
  }
  feed.take(board as Sections);
  return { board, feed };
}

const bytesOf = once((value: object): number => Buffer.byteLength(JSON.stringify(value)));

function sectionBytes(value: unknown): number {
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, row) => sum + 1 + sectionBytes(row), 2);
  }
  return value !== null && typeof value === "object" ? bytesOf(value) : 24;
}

/**
 * The board as a window gets it. An answer to a click stays below 400 KB: the sections it leaves out are
 * named, and the window keeps its own copy until it asks for the changes. The first load wants it whole.
 */
export function buildLiveSnapshot(db: ExecutiveCenterDb, opts?: { lite?: boolean }): BoardSnapshot {
  const { board } = readLiveBoard(db);
  if (opts?.lite === false) return board;
  let bytes = Object.values(board).reduce<number>((sum, value) => sum + 24 + sectionBytes(value), 0);
  const leftOut: string[] = [];
  const answer = { ...board, leftOut } as Sections;
  for (const section of SLOW_SECTIONS) {
    if (bytes <= CLICK_ANSWER_BYTES) break;
    const value = answer[section];
    bytes -= sectionBytes(value);
    answer[section] = Array.isArray(value) ? [] : null;
    leftOut.push(section);
  }
  return answer as BoardSnapshot;
}

/** What waits for the owner. A mode that he can still take back does not count here, though his windows show it already. */
export const queueOf = (db: ExecutiveCenterDb, now = Date.now()): OwnerQueue =>
  ownerQueue({ ...buildLiveSnapshot(db, { lite: false }), projects: db.getSnapshot().projects }, null, now);

let answerKeys: string[] | null = null;

/**
 * The answer to a click that is built when somebody looks at it, with the time at which it was promised.
 * An ordinary object for every reader: its fields are listed, copied and written as JSON like any other.
 */
export function buildAnswerWhenRead(db: ExecutiveCenterDb, updatedAt: number): BoardSnapshot {
  let built: Sections | null = null;
  const read = () => (built ??= buildLiveSnapshot(db) as Sections);
  answerKeys ??= Object.keys(read());
  const answer = {};
  for (const key of answerKeys) {
    Object.defineProperty(answer, key, {
      enumerable: true,
      configurable: true,
      get: () => (key === "updatedAt" ? updatedAt : read()[key]),
    });
  }
  return answer as BoardSnapshot;
}

/** What changed since the version a window has; all of it for a window of an earlier start. */
export function readBoardChanges(db: ExecutiveCenterDb, since: string | null): BoardChanges {
  const { board, feed } = readLiveBoard(db);
  const changes = feed.since(since);
  changes.board.updatedAt = board.updatedAt;
  return changes;
}
