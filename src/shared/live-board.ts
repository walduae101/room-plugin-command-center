/**
 * The board on its way to a window. A window gets the whole board once and after that only the rows that
 * changed. Free of zod, because the windows load this file.
 */
import type { BoardSnapshot, TaskItem, TaskMergeStatus } from "./ui-model";

/** A task finished some time ago: only what lists, counts and dependencies need. Its sheet loads the rest. */
export type FinishedTaskRow = Pick<
  TaskItem,
  | "id"
  | "projectId"
  | "milestoneId"
  | "title"
  | "ownerTitle"
  | "assignedSeatId"
  | "priority"
  | "riskLevel"
  | "approvalSource"
  | "environmentId"
  | "finishedAt"
  | "createdAt"
  | "updatedAt"
> & {
  ownerStep?: true;
  revisions?: number;
  checksPassed?: boolean;
  mergeStatus?: Exclude<TaskMergeStatus, "none">;
  dependsOn?: string[];
};

/** What `getBoardChanges` answers. */
export type BoardChanges = {
  version: string;
  /** Only the sections named here are in `board`; everything else is as it was. */
  sections: string[];
  /** Of a section named here `board` holds the new and changed rows, and this is its complete order. */
  order: Record<string, string[]>;
  board: Partial<BoardSnapshot>;
};

/** Sections whose rows travel one by one, with the field that names a row. */
export const BOARD_ROW_KEYS: Readonly<Record<string, string>> = {
  projects: "projectId",
  milestones: "id",
  seats: "id",
  agentMessages: "id",
  tasks: "id",
  finishedTasks: "id",
  subtasks: "id",
  evidence: "id",
  decisions: "id",
  projectReferenceImages: "id",
  projectMemories: "projectId",
  mergeQueue: "id",
  projectLessons: "id",
  providerHealth: "providerId",
  escalations: "id",
  activity: "id",
  orders: "id",
};

type Sections = Record<string, unknown>;
type Row = Record<string, unknown>;

export function toFinishedTaskRow(task: TaskItem): FinishedTaskRow {
  const checksPassed = task.lastExecutionReceipt?.harnessPassed;
  return {
    id: task.id,
    projectId: task.projectId,
    milestoneId: task.milestoneId,
    title: task.title,
    assignedSeatId: task.assignedSeatId,
    priority: task.priority,
    riskLevel: task.riskLevel,
    approvalSource: task.approvalSource,
    environmentId: task.environmentId,
    finishedAt: task.finishedAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.ownerTitle ? { ownerTitle: task.ownerTitle } : {}),
    ...(task.ownerKind === "human" ? { ownerStep: true as const } : {}),
    ...(task.autoRevisionCount ? { revisions: task.autoRevisionCount } : {}),
    ...(typeof checksPassed === "boolean" ? { checksPassed } : {}),
    ...(task.mergeStatus && task.mergeStatus !== "none" ? { mergeStatus: task.mergeStatus } : {}),
    ...(task.dependsOn?.length ? { dependsOn: task.dependsOn } : {}),
  };
}

function toTask(row: FinishedTaskRow): TaskItem {
  return {
    id: row.id,
    projectId: row.projectId,
    milestoneId: row.milestoneId,
    title: row.title,
    ...(row.ownerTitle ? { ownerTitle: row.ownerTitle } : {}),
    targetOutcome: "",
    description: "",
    assignedSeatId: row.assignedSeatId,
    ownerKind: row.ownerStep ? "human" : "agent",
    stage: "done",
    priority: row.priority,
    progressPct: 100,
    pipelineTemplateId: "pipe_standard",
    currentStepIndex: 0,
    activeThreadId: null,
    environmentId: row.environmentId,
    branchName: null,
    threadVisibility: "hidden",
    useSwarm: true,
    swarmMaxAgents: 4,
    riskLevel: row.riskLevel,
    approvalSource: row.approvalSource,
    reviewLane: "owner",
    approvedBySeatId: null,
    approvalAuditNote: "",
    reviewLaneEnteredAt: null,
    autoRevisionCount: row.revisions ?? 0,
    criticVerdict: "none",
    criticSummary: "",
    lastHeartbeatAt: null,
    lastError: null,
    blockedKind: "none",
    blockedReason: "",
    humanOnlyReason: null,
    humanOnlyJustification: "",
    dependsOn: row.dependsOn ?? [],
    ownedPaths: [],
    handoffPackets: [],
    lastExecutionReceipt:
      row.checksPassed === undefined
        ? null
        : {
            capturedAt: row.updatedAt,
            commands: [],
            changedFiles: [],
            harnessPassed: row.checksPassed,
            harnessSummary: "",
          },
    mergeStatus: row.mergeStatus ?? "none",
    tournamentState: null,
    startWait: null,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const finishedTasks = new WeakMap<FinishedTaskRow, TaskItem>();

/** The board as the screens read it: finished tasks are ordinary tasks again, in the order of the server. */
export function openBoard(board: BoardSnapshot): BoardSnapshot {
  if (!board.finishedTasks?.length) return board;
  const finished = board.finishedTasks.map((row) => {
    const known = finishedTasks.get(row);
    if (known) return known;
    const task = toTask(row);
    finishedTasks.set(row, task);
    return task;
  });
  return {
    ...board,
    tasks: [...board.tasks, ...finished].sort(
      (a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt,
    ),
    finishedTasks: [],
  };
}

/** The answer to a click names the sections it left out; the window goes on with its own copy of them. */
export function fillLeftOut(known: BoardSnapshot, next: BoardSnapshot): BoardSnapshot {
  if (!next.leftOut?.length) return next;
  const full: Sections = { ...next, leftOut: [] };
  for (const section of next.leftOut) full[section] = (known as Sections)[section];
  if (!next.leftOut.includes("finishedTasks")) return full as BoardSnapshot;
  // A task that has just left the newest finished ones is in neither list of this answer.
  const sent = new Set(next.tasks.map((t) => t.id));
  full.finishedTasks = (known.finishedTasks ?? []).filter((t) => !sent.has(t.id));
  full.tasks = [...next.tasks, ...known.tasks.filter((t) => t.stage === "done" && !sent.has(t.id))];
  return full as BoardSnapshot;
}

/** Puts the changes into the board of the window. Null when they do not fit it: then the window loads all of it. */
export function applyBoardChanges(known: BoardSnapshot, changes: BoardChanges): BoardSnapshot | null {
  const next: Sections = { ...known, version: changes.version };
  const sent = changes.board as Sections;
  for (const section of changes.sections) {
    const order = changes.order[section];
    if (!order) {
      next[section] = sent[section];
      continue;
    }
    const keyField = BOARD_ROW_KEYS[section]!;
    const rows = new Map<unknown, Row>();
    for (const row of ((known as Sections)[section] ?? []) as Row[]) rows.set(row[keyField], row);
    for (const row of (sent[section] ?? []) as Row[]) rows.set(row[keyField], row);
    const merged = order.map((key) => rows.get(key));
    if (merged.includes(undefined)) return null;
    next[section] = merged;
  }
  if (typeof sent.updatedAt === "number") next.updatedAt = sent.updatedAt;
  return next as BoardSnapshot;
}

/** Boards of one start of the plugin are ordered by time; after a new start only the new ones count. */
export function isOlderBoard(next: BoardSnapshot, known: BoardSnapshot): boolean {
  const start = (board: BoardSnapshot) => board.version?.split(".")[0];
  if (next.version && known.version && start(next) !== start(known)) return false;
  return next.updatedAt > 0 && known.updatedAt > 0 && next.updatedAt < known.updatedAt;
}
