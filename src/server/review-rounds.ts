import { cutAtWord } from "../shared/cut-text";
import { SHOWN } from "../shared/field-limits";
import type { AutonomyMode, EvidenceItem, TaskItem } from "../shared/model";
import type { ExecutiveCenterDb } from "./db";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";

/** The one limit for all automatic repairs of a task together: reviewer, failed checks, obstacles and GM. */
export const MAX_REPAIR_CYCLES = 4;
/** The first repairs keep the model and only raise its effort. */
export const EFFORT_REPAIRS = 2;

type Model = { providerId: string; model: string };

export type ChangeRequestAuthor = "owner" | "gm" | "critic" | "checks";

/** Who wrote an evidence row. Only the agents' own reports are judged. */
export type EvidenceOrigin = "" | "capture" | "board" | "change_request";

/**
 * A round lasts from the start of the work until the task is handed in and started again. Everything
 * the agents report during a round is one submission, and a verdict counts only for that submission.
 */
export type TaskReviewState = {
  round: number;
  /** Id of the newest evidence row that belongs to an earlier round. */
  after: string | null;
  /** The task was handed in during this round, so its next start opens a new one. */
  handedIn: boolean;
  /** Key of the submission the stored verdict belongs to. */
  judged: string | null;
  /** False when that verdict is a pass that is too weak to approve without the GM. */
  approvable: boolean;
  /** The AI reviewer could not be reached: how often in a row, and when to ask again. */
  retry: { attempts: number; at: number } | null;
  /** Names the files and commands that the check result in the receipt belongs to. */
  checked: string | null;
  /** Which seat worked on which step with which model, newest first. */
  workers: Array<Model & { step: number; seatId: string | null; effort: string; /** When it began; older entries do not know. */ at?: number }>;
  /** Where it waited before it went to the owner at `at`, only because he approves everything in this project. */
  handedOver: { at: number | null; from: Pick<TaskItem, "reviewLane" | "reviewLaneEnteredAt"> } | null;
  /**
   * The answer (`by`, given `at`) in which he has agreed to this submission before, or that there is none.
   * `newest`: the last that he had said as it was read, where there is none the last answer that was looked at, or
   * `null` when a manager has put the work before him or he has put it off: then it stays his.
   */
  agreed: { submission: string; newest: string | null; by: string | null; at: number } | null;
  /** Every answer that has stood for his approval of this work, also of an earlier submission. */
  stoodFor: string[];
};

export const NEW_REVIEW_STATE: TaskReviewState = {
  round: 0,
  after: null,
  handedIn: false,
  judged: null,
  approvable: true,
  retry: null,
  checked: null,
  workers: [],
  handedOver: null,
  agreed: null,
  stoodFor: [],
};

/** Meta key of the chat that handed in the current submission. */
export const evidenceThreadKey = (taskId: string) => `task_evidence_thread:${taskId}`;

/** Meta key of the time when the agents of a task were asked for a picture of the result. It is asked once, whatever round. */
export const proofAskedKey = (taskId: string) => `task_proof_asked:${taskId}`;

/** What was handed in during the current round, newest first. */
export type Submission = {
  key: string;
  /** The agents' own reports. */
  reports: EvidenceItem[];
  /** The reports and the browser pictures the board took. */
  evidence: EvidenceItem[];
};

const RETRY_MINUTES = [2, 5, 15, 30] as const;

export function reviewerRetryDelayMs(attempt: number): number {
  return RETRY_MINUTES[Math.max(0, Math.min(attempt, RETRY_MINUTES.length) - 1)]! * 60_000;
}

export function repairLimit(project: { autonomyMode: AutonomyMode; maxAutoRevisions: number }): number {
  return project.autonomyMode === "full_autonomous"
    ? MAX_REPAIR_CYCLES
    : Math.min(MAX_REPAIR_CYCLES, project.maxAutoRevisions);
}

/**
 * Puts the allowed models in the order in which they may repair a step: first the model that did it, with
 * more effort, then another model, then another provider. What is in `failed` stays at the end.
 */
export function orderModelsForRepair<T extends Model>(
  candidates: readonly T[],
  repair: number,
  /** The models that worked on the step, newest first. */
  used: readonly Model[],
  /** Providers, or single models of them, that could not work just now. */
  failed: readonly string[] = [],
): T[] {
  const [last, ...earlier] = used;
  if (repair < 1 || !last) return [...candidates];
  const isSame = (a: Model, b: Model) => a.providerId === b.providerId && a.model === b.model;
  const rank = (c: T): number => {
    const names = [c.providerId, `${c.providerId}/${c.model}`, `${c.providerId}:${c.model}`];
    if (names.some((name) => failed.includes(name))) return 4;
    if (repair <= EFFORT_REPAIRS) return isSame(c, last) ? 0 : 1;
    if (isSame(c, last)) return 3;
    const lastProvider = c.providerId === last.providerId;
    if (repair === EFFORT_REPAIRS + 1) return earlier.some((u) => isSame(u, c)) ? 2 : lastProvider ? 0 : 1;
    return lastProvider ? 2 : earlier.some((u) => u.providerId === c.providerId) ? 1 : 0;
  };
  return [...candidates].sort((a, b) => rank(a) - rank(b));
}

/** What was already tried on a task without the owner, for the manager who decides how it goes on. */
export function describeRepairs(db: ExecutiveCenterDb, task: TaskItem): string {
  if (task.autoRevisionCount === 0) return "";
  const requests = db.listChangeRequests(task.id);
  const models = db
    .getTaskReviewState(task.id)
    .workers.filter((w) => w.model)
    .map((w) => `${w.providerId}/${w.model}${w.effort ? ` (${w.effort})` : ""}`);
  return [
    `Repairs without the owner so far: ${task.autoRevisionCount} of ${MAX_REPAIR_CYCLES}.`,
    requests.length > 0
      ? `Change requests, newest first:\n${wrapUntrustedData("change_requests", requests.map((r) => `- ${cutAtWord(r, SHOWN.changeRequest)}`).join("\n"), 1_600)}`
      : "",
    models.length > 0 ? `Models that worked on it, newest first: ${[...new Set(models)].join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export const CHANGE_REQUEST_SEATS: Record<ChangeRequestAuthor, string | null> = {
  owner: null,
  gm: "seat_gm",
  critic: "seat_reviewer",
  checks: "seat_reviewer",
};

/** Keeps a change request under its real author. It is no report of an agent, so nobody judges it. */
export function recordChangeRequest(
  db: ExecutiveCenterDb,
  taskId: string,
  author: ChangeRequestAuthor,
  request: { summary: string; details: string },
): void {
  db.recordModelVerdict(taskId, "revised");
  db.addEvidence({
    taskId,
    authorSeatId: CHANGE_REQUEST_SEATS[author],
    kind: "report",
    summary: `${changeRequestLabel(author, db.getLocale() === "ar")}: ${redactSensitiveText(request.summary).slice(0, SHOWN.changeRequest)}`,
    details: request.details,
    origin: "change_request",
  });
}

export function changeRequestLabel(author: ChangeRequestAuthor, ar: boolean): string {
  switch (author) {
    case "owner":
      return ar ? "طلب المالك تعديلات" : "Owner requested changes";
    case "gm":
      return ar ? "طلب مدير المشروع تعديلات" : "The manager asked for changes";
    case "critic":
      return ar ? "طلب المراجع تعديلات" : "The reviewer asked for changes";
    case "checks":
      return ar ? "فشل فحص المشروع ويحتاج إصلاحًا" : "A project check failed and needs a fix";
  }
}
