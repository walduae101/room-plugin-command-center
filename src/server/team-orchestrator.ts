import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  type BoardSnapshot,
  DEFAULT_MAX_CONCURRENT_SWARMS,
  MAX_ACTIVE_PROJECT_SEATS,
  MAX_CONCURRENT_SWARMS_CAP,
  buildNumberedAgentTabs,
  getUnmetDependencies,
  isSeatVisibleInProject,
  ownName,
  resolveSeatRoleKey,
  type AgentMessageItem,
  type AgentMessageKind,
  type AgentSeat,
  type ProjectProfile,
  type SeatRoleIconKey,
  type TaskItem,
} from "../shared/ui-model";
import { cutAtWord } from "../shared/cut-text";
import { AGENT_LIMITS, SHOWN } from "../shared/field-limits";
import { isolated } from "../shared/isolated";
import { HIS_DECISIONS } from "../shared/owner-gates";
import { needsOwnersWord, putOffTasks, tasksInQuestion } from "../shared/owner-waits";
import { answerRule } from "../shared/plain-answer";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import {
  ensureAgentSeatThread,
  ensureProjectGmThread,
  kickAutoSwarmQueue,
  publishSnapshot,
} from "./orchestrator";
import { asHeMeant } from "./owner-answers";
import { formatOwnerDirectivesForPrompt } from "./owner-directives";
import { restsNow } from "./project-stop";
import { redactSensitiveText } from "./redaction";
import { formatWorkWithoutStage } from "./stage-links";
import { findTaskStartWait, isPutOff, loadStartBoard } from "./task-start";
import { gameContextOf, gameRoleOf, gameWorkOf, type GameContext } from "./game-work";

export const PEER_MSG_LIMIT_PER_WINDOW = 6;
export const PEER_MSG_WINDOW_MS = 10 * 60 * 1000;
export const MAX_PEER_MSG_HOP_DEPTH = 3;
/** So many agents a manager may ask about one task, besides the one who has it. */
export const MAX_ADVISERS_PER_TASK = 2;
const ADVISERS_WINDOW_MS = 30 * 60 * 1000;
export const GM_SUPERVISION_COOLDOWN_MS = 10 * 60 * 1000;
/** Shorter retry window after a failed supervision send, instead of a full cooldown. */
export const GM_SUPERVISION_RETRY_MS = 60 * 1000;
export const SEAT_WAKE_COOLDOWN_MS = 8 * 60 * 1000;

const lastGmSupervisionAtByProject = new BoundedMap<string, number>(500);
/** What the board said at the last supervision, and how many in a row found nothing new. */
const supervisedBoardByProject = new BoundedMap<string, { facts: string; unchanged: number }>(500);
/** Each supervision without news doubles the pause, up to 32 times the normal one (more than 5 hours). */
const MAX_UNCHANGED_SUPERVISIONS = 5;

/** What a manager could act on. Times and texts are left out: they change without any progress. */
/** Tasks that wait for the owner although nothing asks him: he cannot know, so they would never go on. */
/** The questions the owner was asked in a project, those about `taskIds` first: one of them may be the one a manager needs. */
export function formatOwnerQuestions(
  decisions: BoardSnapshot["decisions"],
  projectId: string,
  taskIds: readonly string[],
): string {
  const about = (d: { taskId?: string | null }) => (d.taskId && taskIds.includes(d.taskId) ? 0 : 1);
  const line = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);
  const asked = decisions
    .filter((d) => d.projectId === projectId)
    .sort((a, b) => about(a) - about(b) || b.createdAt - a.createdAt)
    .slice(0, 8)
    .map(
      (d) =>
        `- ${d.id}${d.taskId ? ` for ${d.taskId}` : ""}: ${line(d.prompt, 90)} -> ${d.status === "open" ? "NOT ANSWERED YET" : line(d.answer ? asHeMeant(d.answer, d.pressed, false) : "no answer", 160)}`,
    );
  return asked.length > 0 ? ["Questions he was asked already:", ...asked].join("\n") : "";
}

function formatUnaskedWaits(tasks: readonly TaskItem[], decisions: BoardSnapshot["decisions"]): string {
  const unasked = [
    ...putOffTasks(tasks).filter((t) => {
      const id = t.startWait?.questionId;
      // A question that was withdrawn asks him nothing any more.
      return id ? !decisions.some((d) => d.id === id) : needsOwnersWord(`${t.startWait?.ar ?? ""} ${t.startWait?.en ?? ""}`);
    }),
    // A closed escalation can leave a task on hold as well. One waited two days for "an authorised decision".
    ...tasks.filter(
      (t) => t.stage === "blocked" && t.blockedKind === "gm_dependency_hold" && needsOwnersWord(t.blockedReason ?? ""),
    ),
  ];
  if (unasked.length === 0) return "";
  return [
    `NOBODY ASKED THE OWNER: ${unasked.length} task(s) were put off until he says something, but no question reaches him:`,
    ...unasked.slice(0, 12).map((t) => `- ${t.id} ${t.title.slice(0, 80)}`),
    `Do this first, for each of them. Is it about ${HIS_DECISIONS}? Then ask him ONE short question per decision with hq_ask_owner_decision and ownerGate: plain words, what he gains and what it costs, which work waits for it, 2 or 3 choices. Then call hq_gm_review_task defer_waiting for the tasks with ownerQuestionId. Is it anything else? Then decide it yourself now and dispatch the task.`,
    "If he already answered it or wants no reminder, do not ask again: pass the id of that question.",
    formatOwnerQuestions(decisions, unasked[0]!.projectId, unasked.map((t) => t.id)),
  ]
    .filter(Boolean)
    .join("\n");
}

function supervisionFacts(snapshot: BoardSnapshot, projectId: string): string {
  return JSON.stringify([
    snapshot.tasks
      .filter((t) => t.projectId === projectId && t.stage !== "done")
      .map((t) => [t.id, t.stage, t.reviewLane, t.currentStepIndex, t.assignedSeatId, t.startWait?.code, t.mergeStatus]),
    snapshot.tasks.filter((t) => t.projectId === projectId && t.stage === "done").length,
    snapshot.decisions.filter((d) => d.projectId === projectId && d.status === "open").map((d) => d.id),
    snapshot.escalations
      .filter((e) => e.projectId === projectId && e.level !== "resolved")
      .map((e) => [e.id, e.level]),
  ]);
}
const lastSeatWakeAtByKey = new BoundedMap<string, number>(500);
let teamOrchestratorDisposed = false;

export const MAX_GLOBAL_CONCURRENT_SENDS = 4;
const MAX_COALESCED_MSGS_PER_THREAD = 4;
const MAX_COALESCED_CHARS_PER_THREAD = 2800;

type PendingSerializedSend = {
  mode: "auto" | "steer";
  messages: Array<{
    text: string;
    resolvers: Array<(result: SerializedSendResult) => void>;
  }>;
};

export type SerializedSendResult = { ok: boolean; error?: string };

/** Error of a message that was refused before it was sent because the room has too many waiting. */
export const SEND_QUEUE_FULL_ERROR = "coalesce queue full";

const activeSendThreads = new Set<string>();
const pendingSendByThread = new Map<string, PendingSerializedSend>();
let inFlightGlobalSends = 0;
const globalSendWaiters: Array<() => void> = [];

function acquireGlobalSendSlot(): Promise<void> {
  if (inFlightGlobalSends < MAX_GLOBAL_CONCURRENT_SENDS) {
    inFlightGlobalSends += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    globalSendWaiters.push(() => {
      inFlightGlobalSends += 1;
      resolve();
    });
  });
}

function releaseGlobalSendSlot(): void {
  inFlightGlobalSends = Math.max(0, inFlightGlobalSends - 1);
  const next = globalSendWaiters.shift();
  if (next) next();
}

/**
 * Serializes `room.sdk.threads.send` per thread and coalesces messages buffered while
 * an earlier send to that same thread is still in flight, capped globally at 4 concurrent sends.
 * Prevents the event-loop storm seen when multiple agents message one busy seat simultaneously.
 */
export function enqueueSerializedThreadSend(
  room: RoomPluginApi,
  threadId: string,
  wireText: string,
  mode: "auto" | "steer" = "auto",
): Promise<boolean> {
  return enqueueSerializedThreadSendDetailed(room, threadId, wireText, mode).then((r) => r.ok);
}

/**
 * Same as enqueueSerializedThreadSend, but reports why a send failed. The owner's own words
 * (`fromOwner`) always get a place in the queue; agents are refused when it is full.
 * A failed send must not be repeated by the caller: after a timeout the message may have arrived.
 */
export function enqueueSerializedThreadSendDetailed(
  room: RoomPluginApi,
  threadId: string,
  wireText: string,
  mode: "auto" | "steer" = "auto",
  fromOwner = false,
): Promise<SerializedSendResult> {
  const clean = redactSensitiveText(wireText).trim();
  if (!clean) return Promise.resolve({ ok: false, error: "empty message" });
  if (typeof room.sdk?.threads?.send !== "function") {
    return Promise.resolve({ ok: false, error: "threads.send unavailable" });
  }

  return new Promise<SerializedSendResult>((resolve) => {
    const existing = pendingSendByThread.get(threadId);
    if (existing) {
      const same = existing.messages.find((m) => m.text === clean);
      if (same) {
        same.resolvers.push(resolve);
      } else {
        if (!fromOwner && existing.messages.length >= MAX_COALESCED_MSGS_PER_THREAD) {
          resolve({ ok: false, error: SEND_QUEUE_FULL_ERROR });
          return;
        }
        existing.messages.push({ text: clean, resolvers: [resolve] });
      }
      if (mode === "steer") existing.mode = "steer";
      return;
    }

    pendingSendByThread.set(threadId, {
      mode,
      messages: [{ text: clean, resolvers: [resolve] }],
    });

    if (!activeSendThreads.has(threadId)) {
      void drainThreadSendQueue(room, threadId);
    }
  });
}

async function drainThreadSendQueue(
  room: RoomPluginApi,
  threadId: string,
): Promise<void> {
  if (activeSendThreads.has(threadId)) return;
  activeSendThreads.add(threadId);
  try {
    while (!teamOrchestratorDisposed && pendingSendByThread.has(threadId)) {
      const pending = pendingSendByThread.get(threadId)!;
      // Whole messages only: one that does not fit waits for the next send instead of losing its end.
      let count = 1;
      let chars = pending.messages[0]!.text.length;
      while (
        count < pending.messages.length &&
        chars + pending.messages[count]!.text.length <= MAX_COALESCED_CHARS_PER_THREAD
      ) {
        chars += pending.messages[count]!.text.length;
        count += 1;
      }
      const batch = pending.messages.splice(0, count);
      if (pending.messages.length === 0) pendingSendByThread.delete(threadId);
      const resolvers = batch.flatMap((m) => m.resolvers);
      const joined =
        batch.length === 1
          ? batch[0]!.text
          : batch
              .map((m, i) => `--- Message ${i + 1}/${batch.length} ---\n${m.text}`)
              .join("\n\n");
      let result: SerializedSendResult = { ok: false };
      await acquireGlobalSendSlot();
      if (teamOrchestratorDisposed) {
        releaseGlobalSendSlot();
        for (const r of resolvers) r({ ok: false, error: "disposed" });
        break;
      }
      try {
        await room.sdk.threads.send({
          threadId,
          mode: pending.mode,
          input: [{ type: "text", text: joined, mentions: [] }],
        });
        result = { ok: true };
      } catch (err) {
        result = { ok: false, error: redactSensitiveText(String(err)).slice(0, 300) };
      } finally {
        releaseGlobalSendSlot();
      }
      for (const r of resolvers) r(result);
    }
  } finally {
    activeSendThreads.delete(threadId);
    if (!teamOrchestratorDisposed && pendingSendByThread.has(threadId)) {
      void drainThreadSendQueue(room, threadId);
    }
  }
}

export function clearTeamOrchestratorState(): void {
  teamOrchestratorDisposed = true;
  lastGmSupervisionAtByProject.clear();
  supervisedBoardByProject.clear();
  lastSeatWakeAtByKey.clear();
  for (const pending of pendingSendByThread.values()) {
    for (const m of pending.messages) {
      for (const r of m.resolvers) r({ ok: false, error: "disposed" });
    }
  }
  pendingSendByThread.clear();
  activeSendThreads.clear();
  const waiters = globalSendWaiters.splice(0, globalSendWaiters.length);
  for (const wake of waiters) wake();
  inFlightGlobalSends = 0;
  // Re-arm immediately for subsequent plugin re-init within the same Node process.
  queueMicrotask(() => {
    teamOrchestratorDisposed = false;
  });
}

type SpecialistTemplate = {
  roleKey: SeatRoleIconKey;
  pattern: RegExp;
  nameAr: string;
  nameEn: string;
  role: string;
  specialty: string;
  color: string;
  inheritFromSeatId: string;
};

export const SPECIALIST_TEMPLATES: readonly SpecialistTemplate[] = [
  {
    roleKey: "designer",
    pattern: /\b(ui|ux|design|figma|css|theme|rtl|ltr|layout|accessib|a11y|wcag)\b|تصميم|واجهة|تجربة|هوية/i,
    nameAr: "مصمم UI/UX",
    nameEn: "UI/UX Designer",
    role: "UI/UX Designer",
    specialty: "Interfaces, design systems, RTL/LTR layout, accessibility",
    color: "#ec4899",
    inheritFromSeatId: "seat_architect",
  },
  {
    roleKey: "mobile",
    pattern: /\b(android|ios|iphone|ipad|flutter|apk|aab|xcode|capacitor|unity|game|kotlin|swift)\b|هاتف|ألعاب|تطبيقات|أندرويد|آيفون/i,
    nameAr: "مهندس موبايل وألعاب",
    nameEn: "Mobile & Game Engineer",
    role: "Mobile & Game Engineer",
    specialty: "Android, iOS, Flutter, Unity, packaging, device verification",
    color: "#06b6d4",
    inheritFromSeatId: "seat_builder",
  },
  {
    roleKey: "security",
    pattern: /\b(security|secops|iam|oidc|oauth|auth|xss|csrf|ssrf|vuln|pentest|firestore\.rules|secret|privacy)\b|أمان|حماية|صلاحيات|ثغرات|خصوصية/i,
    nameAr: "مدقق أمان",
    nameEn: "Security Auditor",
    role: "Security Auditor",
    specialty: "Auth isolation, IAM/OIDC, vulnerability audits, secret hygiene",
    color: "#f59e0b",
    inheritFromSeatId: "seat_reviewer",
  },
  {
    roleKey: "devops",
    pattern: /\b(devops|ci\/cd|docker|kubernetes|staging|preview|deploy|pipeline|github\s+actions|infra|cloud\s+run|nginx)\b|نشر|سحابة|خادم|بنية|تشغيل/i,
    nameAr: "مهندس DevOps",
    nameEn: "DevOps Engineer",
    role: "DevOps Engineer",
    specialty: "Staging/preview deploys, CI/CD pipelines, reliability & ops",
    color: "#14b8a6",
    inheritFromSeatId: "seat_builder",
  },
];

const CORE_ROLE_CLONE_META: Partial<
  Record<
    SeatRoleIconKey,
    { nameAr: string; nameEn: string; role: string; color: string; inherit: string }
  >
> = {
  builder: {
    nameAr: "مطوّر",
    nameEn: "Builder",
    role: "Implementation Engineer",
    color: "#10a37f",
    inherit: "seat_builder",
  },
  qa: {
    nameAr: "فاحص جودة",
    nameEn: "QA Verifier",
    role: "Tests & Evidence",
    color: "#d97757",
    inherit: "seat_qa",
  },
  reviewer: {
    nameAr: "مراجع كود",
    nameEn: "Reviewer",
    role: "Code & Quality Reviewer",
    color: "#a78bfa",
    inherit: "seat_reviewer",
  },
  architect: {
    nameAr: "معماري",
    nameEn: "Architect",
    role: "Plan & System Design",
    color: "#4d88f7",
    inherit: "seat_architect",
  },
  researcher: {
    nameAr: "باحث",
    nameEn: "Researcher",
    role: "Discovery & Specs",
    color: "#38bdf8",
    inherit: "seat_researcher",
  },
};

export type StaffingProposal = {
  name: string;
  role: string;
  specialty: string;
  color: string;
  reason: string;
  inheritFromSeatId: string;
  allowMultipleOfRole: boolean;
};

/**
 * Detects missing specialist roles and congested duplicate roles that should be
 * hired as numbered project seats (capped strictly by MAX_ACTIVE_PROJECT_SEATS
 * and `project.maxConcurrentSwarms`).
 */
export function detectMissingSpecialistRoles(
  project: ProjectProfile,
  tasks: readonly TaskItem[],
  activeSeats: readonly AgentSeat[],
  locale: "ar" | "en",
): StaffingProposal[] {
  const ar = locale === "ar";
  const projectTasks = tasks.filter((t) => t.projectId === project.projectId);
  const taskById = new Map(projectTasks.map((t) => [t.id, t]));
  const unfinished = projectTasks.filter(
    (t) =>
      t.ownerKind === "agent" &&
      (t.stage === "doing" ||
        (t.stage === "backlog" && getUnmetDependencies(t, taskById).length === 0)),
  );
  if (unfinished.length === 0) return [];

  const visibleNonGm = activeSeats.filter(
    (s) => !s.isGm && isSeatVisibleInProject(s, project.projectId),
  );
  const currentProjectSeatCount = visibleNonGm.filter(
    (s) => s.scope === "project" && s.projectId === project.projectId,
  ).length;
  let remainingBudget = Math.max(0, MAX_ACTIVE_PROJECT_SEATS - currentProjectSeatCount);
  if (remainingBudget <= 0) return [];

  const proposals: StaffingProposal[] = [];
  const existingKeys = new Set(visibleNonGm.map((s) => resolveSeatRoleKey(s)));
  const game = gameContextOf(project);

  // 1) Missing domain specialist roles matching open tasks
  for (const tpl of SPECIALIST_TEMPLATES) {
    if (remainingBudget <= 0) break;
    if (existingKeys.has(tpl.roleKey)) continue;
    const matchedTask = unfinished.find((t) => {
      const saysSo = tpl.pattern.test(`${t.title} ${t.targetOutcome}`);
      const gameRole = gameRoleOf(t, game);
      // One fault in a game is no reason to hire: the team that is there repairs it.
      return gameRole ? gameRole === tpl.roleKey && (saysSo || gameWorkOf(t, game)?.job !== "repair") : saysSo;
    });
    if (!matchedTask) continue;
    proposals.push({
      name: ar ? tpl.nameAr : tpl.nameEn,
      role: tpl.role,
      specialty: tpl.specialty,
      color: tpl.color,
      reason: `Auto-staffed specialist for "${matchedTask.title.slice(0, 80)}"`,
      inheritFromSeatId: tpl.inheritFromSeatId,
      allowMultipleOfRole: false,
    });
    existingKeys.add(tpl.roleKey);
    remainingBudget -= 1;
  }

  // 2) Parallel numbered seats when >= 2 independent tasks crowd the same role
  const cap = Math.max(
    1,
    Math.min(
      MAX_CONCURRENT_SWARMS_CAP,
      project.maxConcurrentSwarms || DEFAULT_MAX_CONCURRENT_SWARMS,
    ),
  );
  const tasksByRole = new Map<SeatRoleIconKey, TaskItem[]>();

  for (const t of unfinished) {
    if (t.stage !== "backlog" && t.stage !== "doing") continue;
    if (t.stage === "backlog" && getUnmetDependencies(t, taskById).length > 0) continue;
    const assigned = t.assignedSeatId
      ? visibleNonGm.find((s) => s.id === t.assignedSeatId) ?? null
      : null;
    const roleKey: SeatRoleIconKey = assigned
      ? resolveSeatRoleKey(assigned)
      : roleKeyFor(t, game, visibleNonGm);
    const list = tasksByRole.get(roleKey) ?? [];
    list.push(t);
    tasksByRole.set(roleKey, list);
  }

  for (const [roleKey, roleTasks] of tasksByRole) {
    if (remainingBudget <= 0) break;
    if (roleTasks.length < 2) continue;
    const meta = CORE_ROLE_CLONE_META[roleKey];
    if (!meta) continue;
    const currentCount = visibleNonGm.filter(
      (s) => resolveSeatRoleKey(s) === roleKey,
    ).length;
    const desiredCount = Math.min(
      Math.max(1, Math.min(3, Math.floor(cap / 2) + 1)),
      Math.ceil(roleTasks.length / 2),
    );
    const toAdd = Math.min(remainingBudget, Math.max(0, desiredCount - currentCount));
    for (let i = 1; i <= toAdd; i++) {
      const nextNum = currentCount + i;
      proposals.push({
        name: `${ar ? meta.nameAr : meta.nameEn} ${nextNum}`,
        role: meta.role,
        specialty: `Parallel ${meta.role} lane #${nextNum} (non-overlapping ownedPaths)`,
        color: meta.color,
        reason: `Auto-scaled parallel role #${nextNum} (${roleTasks.length} concurrent tasks)`,
        inheritFromSeatId: meta.inherit,
        allowMultipleOfRole: true,
      });
      remainingBudget -= 1;
    }
  }

  return proposals;
}

/** The staffing would take this agent back in the next round, so letting him go only makes noise. */
export function isStillWanted(
  project: ProjectProfile,
  tasks: readonly TaskItem[],
  seats: readonly AgentSeat[],
  seat: AgentSeat,
): boolean {
  if (project.autonomyMode !== "full_autonomous") return false;
  const is = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const others = seats.filter((s) => s.id !== seat.id);
  return (["ar", "en"] as const).some((locale) =>
    detectMissingSpecialistRoles(project, tasks, others, locale).some(
      (p) => is(p.name, seat.name) || (!p.allowMultipleOfRole && is(p.role, seat.role)),
    ),
  );
}

/**
 * Work on a game goes to the one who builds games instead of the builder. A check stays with those who check, and
 * what a title asks of a specialist whom the project has hired, such as its designer, stays with him.
 */
function roleKeyFor(task: TaskItem, game: GameContext, seats: readonly AgentSeat[]): SeatRoleIconKey {
  const gameRole = gameRoleOf(task, game);
  if (!gameRole) return inferRoleKeyFromText(`${task.title} ${task.targetOutcome}`);
  const own = inferRoleKeyFromText(task.title);
  const isHired = own !== "builder" && seats.some((s) => s.scope === "project" && resolveSeatRoleKey(s) === own);
  return own === "qa" || own === "reviewer" || isHired ? own : gameRole;
}

function inferRoleKeyFromText(text: string): SeatRoleIconKey {
  for (const tpl of SPECIALIST_TEMPLATES) {
    if (tpl.pattern.test(text)) return tpl.roleKey;
  }
  if (/\b(qa|test|verif|e2e)\b|اختبار|فحص|جودة/i.test(text)) return "qa";
  if (/\b(review|audit|critic)\b|مراجع|تدقيق|ناقد/i.test(text)) return "reviewer";
  if (/\b(arch|plan|spec)\b|معمار|تخطيط/i.test(text)) return "architect";
  if (/\b(research|discover|investigat)\b|بحث/i.test(text)) return "researcher";
  return "builder";
}

/**
 * Ensures missing specialists & numbered duplicate roles exist for a `full_autonomous`
 * project, and load-balances queued `backlog` tasks across seats with zero overlapping
 * `ownedPaths` or duplicate assignments.
 */
export async function ensureTeamStaffingForProject(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<{ hiredSeatIds: string[]; reassignedTaskIds: string[] }> {
  const project = db.getProject(projectId);
  if (
    !project ||
    project.status !== "active" ||
    project.pausedByOwner ||
    project.autonomyMode !== "full_autonomous"
  ) {
    return { hiredSeatIds: [], reassignedTaskIds: [] };
  }

  const snap = db.getSnapshot();
  const proposals = detectMissingSpecialistRoles(
    project,
    snap.tasks,
    snap.seats,
    snap.locale,
  );
  const hiredSeatIds: string[] = [];

  for (const prop of proposals) {
    try {
      const hired = db.hireProjectAgent({
        projectId,
        name: prop.name,
        role: prop.role,
        specialty: prop.specialty,
        color: prop.color,
        hireReason: prop.reason,
        hiredBy: "executive_gm",
        autoRetireWhenIdle: true,
        modelInheritFromSeatId: prop.inheritFromSeatId,
        allowMultipleOfRole: prop.allowMultipleOfRole,
      });
      if (hired.action === "hired" || hired.action === "reactivated") {
        hiredSeatIds.push(hired.seat.id);
      }
    } catch (err) {
      room.log.warn(`Auto-staffing skipped "${prop.name}" in ${projectId}: ${String(err)}`);
    }
  }

  // Load-balance ready backlog tasks across matching active seats without collisions
  const freshSnap = db.getSnapshot();
  const projectTasks = freshSnap.tasks.filter((t) => t.projectId === projectId);
  const visibleSeats = freshSnap.seats.filter(
    (s) => !s.isGm && isSeatVisibleInProject(s, projectId),
  );
  const reassignedTaskIds: string[] = [];

  if (visibleSeats.length > 0) {
    const loadBySeat = new Map<string, number>();
    for (const s of visibleSeats) loadBySeat.set(s.id, 0);
    for (const t of projectTasks) {
      if ((t.stage === "doing" || t.stage === "review") && t.assignedSeatId) {
        loadBySeat.set(t.assignedSeatId, (loadBySeat.get(t.assignedSeatId) ?? 0) + 1);
      }
    }

    const board = loadStartBoard(db, projectId);
    const backlogReady = board.tasks.filter((t) => {
      if (t.stage !== "backlog" || t.ownerKind !== "agent") return false;
      const wait = findTaskStartWait(db, t, {}, board);
      return wait === null || wait.code === "no_slot";
    });

    const game = gameContextOf(project);
    for (const task of backlogReady) {
      const desiredRole = roleKeyFor(task, game, visibleSeats);
      const roleMatches = visibleSeats.filter((s) => resolveSeatRoleKey(s) === desiredRole);
      const pool = roleMatches.length > 0 ? roleMatches : visibleSeats;
      const leastBusy = [...pool].sort(
        (a, b) =>
          (loadBySeat.get(a.id) ?? 0) - (loadBySeat.get(b.id) ?? 0) ||
          (b.scope === "project" ? 1 : 0) - (a.scope === "project" ? 1 : 0) ||
          a.id.localeCompare(b.id),
      )[0];
      if (!leastBusy) continue;
      loadBySeat.set(leastBusy.id, (loadBySeat.get(leastBusy.id) ?? 0) + 1);
      if (task.assignedSeatId !== leastBusy.id) {
        const currentSeatLoad = task.assignedSeatId
          ? (loadBySeat.get(task.assignedSeatId) ?? 0)
          : 999;
        if (!task.assignedSeatId || currentSeatLoad > (loadBySeat.get(leastBusy.id) ?? 0)) {
          db.updateTask(task.id, { assignedSeatId: leastBusy.id }, "owner");
          reassignedTaskIds.push(task.id);
        }
      }
    }
  }

  return { hiredSeatIds, reassignedTaskIds };
}

/**
 * Keeps a `full_autonomous` project's GM and assigned agent seats staffed,
 * awake, supervised, and executing tasks without manual user prodding.
 */
export async function keepTeamActiveAndCollaborating(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  opts?: { now?: number; force?: boolean },
): Promise<{
  hiredSeatIds: string[];
  awakenedSeatIds: string[];
  gmWoken: boolean;
  kickedTaskIds: string[];
}> {
  const now = opts?.now ?? Date.now();
  const project = db.getProject(projectId);
  if (
    !project ||
    project.status !== "active" ||
    project.pausedByOwner ||
    project.autonomyMode !== "full_autonomous"
  ) {
    return { hiredSeatIds: [], awakenedSeatIds: [], gmWoken: false, kickedTaskIds: [] };
  }

  const snap0 = db.getSnapshot();
  const hasBlockingReqDecision = snap0.decisions.some(
    (d) =>
      d.projectId === projectId &&
      d.status === "open" &&
      d.blocking &&
      d.category === "requirements",
  );
  if (!opts?.force && hasBlockingReqDecision) {
    return { hiredSeatIds: [], awakenedSeatIds: [], gmWoken: false, kickedTaskIds: [] };
  }

  const projectTasks0 = snap0.tasks.filter((t) => t.projectId === projectId);
  const taskById0 = new Map(projectTasks0.map((t) => [t.id, t]));
  const waitsForOwner = tasksInQuestion(snap0.decisions, projectTasks0);
  for (const e of snap0.escalations) if (e.level === "human") waitsForOwner.add(e.taskId);
  const actionable = projectTasks0.filter((t) => {
    if (t.ownerKind !== "agent") return false;
    if (t.stage === "done" || t.stage === "blocked") return false;
    if (db.findOpenTakeoverByTask(t.id)) return false;
    if (waitsForOwner.has(t.id)) return false;
    if (t.stage === "review" && t.reviewLane === "owner") return false;
    if (t.stage === "backlog" && getUnmetDependencies(t, taskById0).length > 0) return false;
    if (isPutOff(t, now)) return false;
    return true;
  });
  const unfinishedFallback = opts?.force
    ? projectTasks0.filter(
        (t) =>
          t.ownerKind === "agent" &&
          t.stage !== "done" &&
          t.stage !== "blocked" &&
          !db.findOpenTakeoverByTask(t.id),
      )
    : actionable;
  // Nothing can go on. The manager is still woken when that is because nobody asked the owner: a project
  // whose every task was put off for his word stood still in silence.
  const onlyToAsk = unfinishedFallback.length === 0;
  if (onlyToAsk && !formatUnaskedWaits(projectTasks0, snap0.decisions)) {
    return { hiredSeatIds: [], awakenedSeatIds: [], gmWoken: false, kickedTaskIds: [] };
  }

  const staffing = onlyToAsk ? { hiredSeatIds: [] } : await ensureTeamStaffingForProject(room, db, projectId);
  const awakenedSeatIds: string[] = [];
  let gmWoken = false;

  // 1) Ensure Project GM thread exists so GM is always active & accessible in tabs.
  let gmThreadId: string | null = project.gmThreadId;
  try {
    const gm = await ensureProjectGmThread(room, db, projectId);
    gmThreadId = gm.threadId;
  } catch (err) {
    room.log.warn(`Could not ensure Project GM for ${projectId}: ${String(err)}`);
  }

  // 2) Ensure persistent seat threads exist for active seats holding tasks in this project.
  const freshSnap = db.getSnapshot();
  const cap = Math.max(
    1,
    Math.min(
      MAX_CONCURRENT_SWARMS_CAP,
      project.maxConcurrentSwarms || DEFAULT_MAX_CONCURRENT_SWARMS,
    ),
  );
  const tabs = buildNumberedAgentTabs({
    seats: freshSnap.seats,
    tasks: freshSnap.tasks,
    seatThreads: freshSnap.seatThreads ?? [],
    agentMessages: freshSnap.agentMessages ?? [],
    projectId,
    locale: freshSnap.locale,
    now,
  });
  const occupiedSeatIds = new Set(
    freshSnap.tasks
      .filter(
        (t) =>
          !onlyToAsk &&
          t.projectId === projectId &&
          t.ownerKind === "agent" &&
          t.stage !== "done" &&
          t.assignedSeatId,
      )
      .map((t) => t.assignedSeatId!),
  );
  const seatsNeedingThread = tabs
    .filter((tab) => occupiedSeatIds.has(tab.seat.id) && !tab.seatThreadId)
    .slice(0, cap);

  for (const tab of seatsNeedingThread) {
    const key = `${projectId}:${tab.seat.id}`;
    const lastWake = lastSeatWakeAtByKey.get(key) ?? 0;
    if (!opts?.force && now - lastWake < SEAT_WAKE_COOLDOWN_MS) continue;
    lastSeatWakeAtByKey.set(key, now);
    try {
      await ensureAgentSeatThread(room, db, {
        seatId: tab.seat.id,
        projectId,
      });
      awakenedSeatIds.push(tab.seat.id);
    } catch (err) {
      room.log.warn(`Could not awaken seat ${tab.seat.id} for ${projectId}: ${String(err)}`);
    }
  }

  // 3) Wake idle Project GM periodically to supervise, review, hire missing roles & prevent duplicate work.
  const lastSup = lastGmSupervisionAtByProject.get(projectId) ?? 0;
  const facts = supervisionFacts(freshSnap, projectId);
  const before = supervisedBoardByProject.get(projectId);
  const unchanged = before?.facts === facts ? Math.min(before.unchanged + 1, MAX_UNCHANGED_SUPERVISIONS) : 0;
  if (
    gmThreadId &&
    (opts?.force || now - lastSup >= GM_SUPERVISION_COOLDOWN_MS * 2 ** unchanged)
  ) {
    let gmBusy = false;
    if (typeof room.sdk?.threads?.get === "function") {
      try {
        const th = await room.sdk.threads.get({ threadId: gmThreadId });
        const st = (th as unknown as { status?: string } | null)?.status;
        gmBusy = st === "active" || st === "starting";
      } catch {
        gmBusy = false;
      }
    }
    if (!gmBusy) {
      lastGmSupervisionAtByProject.set(projectId, now);
      const projTasks = freshSnap.tasks.filter((t) => t.projectId === projectId);
      const doing = projTasks.filter((t) => t.stage === "doing").length;
      const review = projTasks.filter((t) => t.stage === "review").length;
      const backlog = projTasks.filter((t) => t.stage === "backlog").length;
      const recentMsgs = db.listAgentMessages({ projectId, limit: 5 });
      const teamSummary = tabs
        .slice(0, 10)
        .map(
          (t) =>
            `- ${t.displayName} [${t.roleLabel}]: ${t.liveState} (doing=${t.activeDoingCount}, rev=${t.activeReviewCount})`,
        )
        .join("\n");
      const msgLines = recentMsgs
        .map((m) => `- ${m.fromName || m.fromSeatId || "System"}: ${m.body.slice(0, 120)}`)
        .join("\n");
      const supervisionText = [
        `[AUTONOMOUS TEAM SUPERVISION & REVISION] Project: ${project.name} (${projectId})`,
        `Queue: doing=${doing}/${cap}, review=${review}, backlog=${backlog}.`,
        teamSummary ? `Team seats:\n${teamSummary}` : "",
        msgLines ? `Recent team chatter:\n${msgLines}` : "",
        formatOwnerDirectivesForPrompt(db, { projectId }),
        formatUnaskedWaits(projTasks, freshSnap.decisions),
        formatWorkWithoutStage(freshSnap, projectId),
        "Check hq_team_status and peer progress via hq_read_agent_chat. Review any pending tasks (hq_gm_review_task), hire missing/numbered specialist roles via hq_hire_project_agent (allowMultipleOfRole=true) if parallel work waits, ensure no two seats overlap on ownedPaths, and coordinate agents via hq_message_agent where their answer changes the next step.",
        // A chat keeps the instructions it began with. This way the managers at work learn it too.
        answerRule(freshSnap.locale === "ar"),
        "Each message opens a whole agent session: it costs quota, about 1 GB of memory, and the time of the work that is really running. A seat without a task may rest. Never hand out extra reads or repeated checks to keep somebody busy, never ask several agents the same thing, and put all questions for one agent into one message.",
      ]
        .filter(Boolean)
        .join("\n");
      const sent = await enqueueSerializedThreadSendDetailed(
        room,
        gmThreadId,
        supervisionText,
        "auto",
      );
      if (sent.ok) {
        gmWoken = true;
        supervisedBoardByProject.set(projectId, { facts, unchanged });
        db.logActivity({
          projectId,
          taskId: null,
          actorSeatId: "seat_gm",
          kind: "gm_team_supervision_sent",
          summary: `Woke Project GM to supervise ${tabs.length} seat(s) (${doing}/${cap} doing, ${review} review, ${backlog} backlog).`,
        });
      } else {
        // The timestamp set above only reserved this attempt; retry after a short window, not a full cooldown.
        lastGmSupervisionAtByProject.set(
          projectId,
          now - GM_SUPERVISION_COOLDOWN_MS * 2 ** unchanged + GM_SUPERVISION_RETRY_MS,
        );
        room.log.warn(
          `GM team supervision send failed for ${projectId}: ${redactSensitiveText(sent.error ?? "unknown error")}`,
        );
      }
    }
  }

  // 4) Kick queued tasks up to cap (supports up to 8 per Decision 1. ج).
  const kickedTaskIds = await kickAutoSwarmQueue(room, db, projectId);
  if (
    staffing.hiredSeatIds.length > 0 ||
    awakenedSeatIds.length > 0 ||
    gmWoken ||
    kickedTaskIds.length > 0
  ) {
    publishSnapshot(room, db);
  }
  return {
    hiredSeatIds: staffing.hiredSeatIds,
    awakenedSeatIds,
    gmWoken,
    kickedTaskIds,
  };
}

/** Who the message was for has all of it in his chat. These lists come with every look at the team. */
const inShort = (message: AgentMessageItem): AgentMessageItem => ({ ...message, body: cutAtWord(message.body, SHOWN.message) });
/** The messages of one chat. Those that reached nobody can be read only here, so they are whole and stand first. */
const messagesWith = (db: ExecutiveCenterDb, projectId: string, seatId: string) => {
  const messages = db.listAgentMessages({ projectId, seatId, limit: 8 });
  return { neverArrived: messages.filter((m) => !m.toThreadId), messages: messages.map(inShort) };
};

/**
 * Returns structured status of every active numbered seat, active ownedPaths locks,
 * ready backlog tasks, and latest peer messages for `projectId`.
 */
export function buildProjectTeamStatus(
  db: ExecutiveCenterDb,
  projectId: string,
  requesterSeatId?: string | null,
) {
  const snap = db.getSnapshot();
  const project = db.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const tabs = buildNumberedAgentTabs({
    seats: snap.seats,
    tasks: snap.tasks,
    seatThreads: snap.seatThreads ?? [],
    agentMessages: snap.agentMessages ?? [],
    projectId,
    locale: snap.locale,
  });
  const projectTasks = snap.tasks.filter((t) => t.projectId === projectId);
  const taskById = new Map(projectTasks.map((t) => [t.id, t]));
  const activeDoing = projectTasks
    .filter((t) => t.stage === "doing")
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      assignedSeatId: t.assignedSeatId,
      ownedPaths: t.ownedPaths ?? [],
      progressPct: t.progressPct,
    }));
  const readyBacklog = projectTasks
    .filter(
      (t) =>
        t.stage === "backlog" &&
        t.ownerKind === "agent" &&
        getUnmetDependencies(t, taskById).length === 0,
    )
    .slice(0, 12)
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      assignedSeatId: t.assignedSeatId,
      ownedPaths: t.ownedPaths ?? [],
      priority: t.priority,
    }));
  const messages = db.listAgentMessages({ projectId, limit: 12 });
  const undelivered = messages.filter(
    (m) => !m.toThreadId && (m.toSeatId === requesterSeatId || (!m.toSeatId && m.fromSeatId !== requesterSeatId)),
  );

  return {
    projectId,
    projectName: project.name,
    autonomyMode: project.autonomyMode,
    maxConcurrentSwarms: project.maxConcurrentSwarms,
    requesterSeatId: requesterSeatId ?? null,
    // This is the only place where he can read them, so they are whole.
    ...(undelivered.length > 0 ? { neverReachedYou: undelivered } : {}),
    gmThreadId: project.gmThreadId,
    seats: tabs.map((tab) => ({
      seatId: tab.seat.id,
      name: tab.displayName,
      role: tab.roleLabel,
      roleKey: tab.roleKey,
      liveState: tab.liveState,
      activeDoingCount: tab.activeDoingCount,
      activeReviewCount: tab.activeReviewCount,
      activeTaskId: tab.activeTaskId,
      activeTaskTitle: tab.activeTaskTitle,
      seatThreadId: tab.seatThreadId,
      recentMessagesCount: tab.recentMessagesCount,
    })),
    activeLocks: activeDoing,
    readyBacklog,
    recentMessages: messages.map(inShort),
    recentOwnerDirectives: db.listOwnerDirectives({ projectId, limit: 10 }),
  };
}

/**
 * Safely reads the latest output/transcript from a peer agent seat's persistent
 * thread, active task thread, or the Project GM thread inside the SAME project only.
 */
export async function readPeerAgentChat(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    projectId: string;
    targetSeatId?: string | null;
    includeGm?: boolean;
    maxChars?: number;
  },
): Promise<{
  ok: boolean;
  projectId: string;
  target: string;
  seatThreadId: string | null;
  activeTaskThreadId: string | null;
  neverArrived: AgentMessageItem[];
  excerpt: string;
  messages: AgentMessageItem[];
}> {
  const project = db.getProject(input.projectId);
  if (!project) throw new Error(`Project not found: ${input.projectId}`);
  const maxChars = Math.max(400, Math.min(4000, Math.round(input.maxChars ?? 2400)));
  const readThreadOutput = async (threadId: string | null): Promise<string> => {
    if (!threadId || typeof room.sdk?.threads?.output !== "function") return "";
    try {
      const out = await room.sdk.threads.output({ threadId });
      return redactSensitiveText(String(out?.output ?? "").trim());
    } catch {
      return "";
    }
  };

  if (input.includeGm || input.targetSeatId === "gm" || input.targetSeatId === "seat_gm") {
    const raw = await readThreadOutput(project.gmThreadId);
    const tail = raw.length > maxChars ? `...${raw.slice(-maxChars)}` : raw;
    const { neverArrived, messages } = messagesWith(db, input.projectId, "seat_gm");
    return {
      ok: true,
      projectId: input.projectId,
      target: "project_gm",
      seatThreadId: project.gmThreadId,
      activeTaskThreadId: null,
      neverArrived,
      excerpt: tail || "(no GM output captured yet)",
      messages,
    };
  }

  const targetSeat = input.targetSeatId ? db.getSeat(input.targetSeatId) : null;
  if (!targetSeat || !isSeatVisibleInProject(targetSeat, input.projectId)) {
    throw new Error("TARGET_SEAT_NOT_IN_PROJECT");
  }

  const targetScope =
    targetSeat.scope === "project" && targetSeat.projectId
      ? targetSeat.projectId
      : input.projectId;
  const seatThreadRec = db.getAgentSeatThread(targetSeat.id, targetScope);
  const activeTask =
    db
      .getSnapshot()
      .tasks.find(
        (t) =>
          t.projectId === input.projectId &&
          t.assignedSeatId === targetSeat.id &&
          (t.stage === "doing" || t.stage === "review"),
      ) ?? null;

  const [seatOut, taskOut] = await Promise.all([
    readThreadOutput(seatThreadRec?.threadId ?? null),
    readThreadOutput(activeTask?.activeThreadId ?? null),
  ]);
  const combined = [
    seatOut ? `[Seat Chat — ${targetSeat.name}]\n${seatOut.slice(-Math.floor(maxChars * 0.6))}` : "",
    taskOut && activeTask
      ? `[Active Task — ${activeTask.title}]\n${taskOut.slice(-Math.floor(maxChars * 0.6))}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const excerpt = combined.length > maxChars ? `...${combined.slice(-maxChars)}` : combined;
  const { neverArrived, messages } = messagesWith(db, input.projectId, targetSeat.id);

  return {
    ok: true,
    projectId: input.projectId,
    target: targetSeat.id,
    seatThreadId: seatThreadRec?.threadId ?? null,
    activeTaskThreadId: activeTask?.activeThreadId ?? null,
    neverArrived,
    excerpt: excerpt || "(no output captured yet)",
    messages,
  };
}

/**
 * Returns a thread already serving this seat in the project, preferring the
 * live worker thread of its active (`doing`) task, then its persistent seat
 * thread. Never spawns or rotates, so a message never lands in a fresh thread
 * while the seat is already working somewhere.
 */
async function findLiveSeatThread(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  seat: AgentSeat,
  projectId: string,
): Promise<string | null> {
  const isLive = async (threadId: string | null | undefined): Promise<boolean> => {
    if (!threadId) return false;
    if (typeof room.sdk?.threads?.get !== "function") return true;
    try {
      const t = await room.sdk.threads.get({ threadId });
      return Boolean(t) && t.archivedAt == null && t.deletedAt == null;
    } catch {
      return false;
    }
  };
  const activeTask = db
    .getSnapshot()
    .tasks.find(
      (t) =>
        t.projectId === projectId &&
        t.assignedSeatId === seat.id &&
        t.stage === "doing" &&
        Boolean(t.activeThreadId) &&
        // Never wake an agent whose session the owner has taken over.
        db.findOpenTakeoverByTask(t.id)?.status !== "human_active",
    );
  if (await isLive(activeTask?.activeThreadId)) return activeTask!.activeThreadId!;
  const scope = seat.scope === "project" && seat.projectId ? seat.projectId : projectId;
  const seatThreadId = db.getAgentSeatThread(seat.id, scope)?.threadId;
  if (await isLive(seatThreadId)) return seatThreadId!;
  return null;
}

/** Managers kept agents without work busy with questions. Each of those is a session that brings no task forward. */
function whyNeedless(db: ExecutiveCenterDb, projectId: string, toSeatId: string, taskId: string | null): string | null {
  const task = taskId ? db.getTask(taskId) : null;
  if (!task || task.projectId !== projectId || task.stage === "done") {
    return "NO_OPEN_TASK: a message opens a whole agent session. Give the taskId of the open task that this agent's answer brings forward, or create that task. A seat without a task rests.";
  }
  if (task.assignedSeatId === toSeatId) return null;
  const asked = new Set(
    db
      .listAgentMessages({ projectId, limit: 200 })
      .filter(
        (m) =>
          m.fromSeatId === "seat_gm" &&
          m.taskId === taskId &&
          m.toSeatId &&
          m.toSeatId !== toSeatId &&
          m.toSeatId !== task.assignedSeatId &&
          Date.now() - m.createdAt <= ADVISERS_WINDOW_MS,
      )
      .map((m) => m.toSeatId),
  );
  return asked.size < MAX_ADVISERS_PER_TASK
    ? null
    : `ENOUGH_ADVICE: ${asked.size} other agents were asked about this task in the last ${ADVISERS_WINDOW_MS / 60_000} minutes. Decide with their answers.`;
}

/**
 * Persists and immediately delivers an inter-agent message (Decision 2. أ),
 * strictly enforcing project isolation, secret redaction, and anti-ping-pong
 * limits (`6 msgs / pair / 10m`, max hop depth `3`).
 */
export async function sendInterAgentMessage(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    projectId: string;
    fromSeatId?: string | null;
    fromName?: string;
    fromThreadId?: string | null;
    toSeatId?: string | null;
    taskId?: string | null;
    kind?: AgentMessageKind;
    body: string;
    hopDepth?: number;
    bypassRateLimit?: boolean;
  },
): Promise<{
  ok: boolean;
  rateLimited?: boolean;
  reason?: string;
  message?: AgentMessageItem;
  deliveredThreadIds: string[];
}> {
  const project = db.getProject(input.projectId);
  if (!project) throw new Error(`Project not found: ${input.projectId}`);
  const cleanBody = redactSensitiveText(input.body.trim()).slice(0, AGENT_LIMITS.agentMessage);
  if (!cleanBody) {
    return { ok: false, reason: "EMPTY_MESSAGE", deliveredThreadIds: [] };
  }
  if (restsNow(room, db, input.projectId)) {
    return {
      ok: false,
      reason: "PROJECT_STOPPED: This project is stopped. Nothing was sent, and nobody works there until the owner resumes it.",
      deliveredThreadIds: [],
    };
  }

  // Compute hopDepth server-side from recent incoming peer messages for this sender seat
  // within the last 2 minutes so LLM callers cannot spoof hopDepth=0 to create ping-pong loops.
  const recentIncoming =
    !input.bypassRateLimit && input.fromSeatId
      ? db
          .listAgentMessages({ projectId: input.projectId, limit: 20 })
          .filter(
            (m) =>
              m.toSeatId === input.fromSeatId &&
              Date.now() - m.createdAt <= 2 * 60_000,
          )
      : [];
  const serverHopDepth =
    recentIncoming.length > 0
      ? Math.max(...recentIncoming.map((m) => Number(m.hopDepth ?? 0))) + 1
      : 0;
  const hopDepth = Math.max(Math.max(0, Math.round(input.hopDepth ?? 0)), serverHopDepth);
  const kind: AgentMessageKind =
    input.kind ?? (!input.toSeatId ? "broadcast" : "direct");

  if (!input.bypassRateLimit) {
    if (hopDepth > MAX_PEER_MSG_HOP_DEPTH) {
      return {
        ok: false,
        rateLimited: true,
        reason: `HOP_DEPTH_LIMIT_EXCEEDED (${MAX_PEER_MSG_HOP_DEPTH})`,
        deliveredThreadIds: [],
      };
    }
    const recentCount = db.countRecentPeerMessages(
      input.projectId,
      input.fromSeatId ?? null,
      input.toSeatId ?? null,
      PEER_MSG_WINDOW_MS,
    );
    if (recentCount >= PEER_MSG_LIMIT_PER_WINDOW) {
      return {
        ok: false,
        rateLimited: true,
        reason: `PEER_MESSAGE_RATE_LIMITED (${PEER_MSG_LIMIT_PER_WINDOW}/${PEER_MSG_WINDOW_MS / 60000}m)`,
        deliveredThreadIds: [],
      };
    }
  }

  const isTargetGm =
    input.toSeatId === "gm" || input.toSeatId === "seat_gm";
  const needless =
    !input.bypassRateLimit && input.fromSeatId === "seat_gm" && input.toSeatId && !isTargetGm
      ? whyNeedless(db, input.projectId, input.toSeatId, input.taskId ?? null)
      : null;
  if (needless) return { ok: false, reason: needless, deliveredThreadIds: [] };
  let targetSeat: AgentSeat | null = null;
  if (input.toSeatId && !isTargetGm) {
    targetSeat = db.getSeat(input.toSeatId);
    if (!targetSeat || !isSeatVisibleInProject(targetSeat, input.projectId)) {
      throw new Error("TARGET_SEAT_NOT_IN_PROJECT");
    }
  }

  const senderLabel =
    input.fromName?.trim() ||
    (input.fromSeatId ? db.getSeat(input.fromSeatId)?.name : null) ||
    "Executive Center";

  const recipientThreadIds: string[] = [];
  if (typeof room.sdk?.threads?.send === "function") {
    if (kind === "broadcast" || !input.toSeatId) {
      const snap = db.getSnapshot();
      const targets = snap.seats
        .filter(
          (s) =>
            !s.isGm &&
            s.id !== input.fromSeatId &&
            isSeatVisibleInProject(s, input.projectId),
        )
        .slice(0, 6);
      for (const s of targets) {
        const live = await findLiveSeatThread(room, db, s, input.projectId);
        if (live) {
          recipientThreadIds.push(live);
        } else if (project.autonomyMode === "full_autonomous" && !project.pausedByOwner) {
          const spawned = await ensureAgentSeatThread(room, db, {
            seatId: s.id,
            projectId: input.projectId,
          }).catch(() => null);
          if (spawned?.threadId) recipientThreadIds.push(spawned.threadId);
        }
      }
    } else if (isTargetGm) {
      const gm = await ensureProjectGmThread(room, db, input.projectId).catch(() => null);
      if (gm?.threadId) recipientThreadIds.push(gm.threadId);
    } else if (targetSeat) {
      const live = await findLiveSeatThread(room, db, targetSeat, input.projectId);
      const ensured = live
        ? { threadId: live }
        : await ensureAgentSeatThread(room, db, {
            seatId: targetSeat.id,
            projectId: input.projectId,
          }).catch(() => null);
      if (ensured?.threadId) recipientThreadIds.push(ensured.threadId);
    }
  }

  const record = db.addAgentMessage({
    projectId: input.projectId,
    fromSeatId: input.fromSeatId ?? null,
    fromName: senderLabel,
    fromThreadId: input.fromThreadId ?? null,
    toSeatId: isTargetGm ? "seat_gm" : (targetSeat?.id ?? null),
    toThreadId: recipientThreadIds[0] ?? null,
    taskId: input.taskId ?? null,
    kind,
    body: cleanBody,
    hopDepth,
  });

  const deliveredThreadIds: string[] = [];
  const nextHop = Math.min(MAX_PEER_MSG_HOP_DEPTH, hopDepth + 1);
  const wireText = [
    `[TEAM MESSAGE | ${kind} | from: ${senderLabel} | hop ${nextHop}/${MAX_PEER_MSG_HOP_DEPTH}]`,
    input.taskId ? `Task: ${input.taskId}` : "",
    cleanBody,
    "Reply via hq_message_agent if coordination is needed (avoid repeating messages).",
  ]
    .filter(Boolean)
    .join("\n");

  const uniqueRecipients = [...new Set(recipientThreadIds)];
  const outcomes = await Promise.all(
    uniqueRecipients.map(async (tid) => {
      const ok = await enqueueSerializedThreadSend(room, tid, wireText, "auto");
      return ok ? tid : null;
    }),
  );
  for (const tid of outcomes) {
    if (tid) deliveredThreadIds.push(tid);
  }
  if (deliveredThreadIds.length === 0) {
    db.noteUndeliveredMessage(record.id);
    record.toThreadId = null;
  }

  db.logActivity({
    projectId: input.projectId,
    taskId: input.taskId ?? null,
    actorSeatId: input.fromSeatId ?? null,
    kind: kind === "broadcast" ? "team_broadcast" : "team_message",
    summary: sayInBoardLanguage(db)(
      `من ${isolated(ownName(senderLabel, true))} إلى ${isTargetGm ? "مدير المشروع" : targetSeat ? isolated(ownName(targetSeat.name, true)) : "كل الفريق"}: ${cleanBody.slice(0, 120)}`,
      `${isolated(senderLabel)} to ${isTargetGm ? "the project's manager" : targetSeat ? isolated(targetSeat.name) : "the whole team"}: ${cleanBody.slice(0, 120)}`,
    ),
  });
  publishSnapshot(room, db);

  // Who got it stands first: the answer of the tool can end in the middle of a long message.
  return { ok: true, deliveredThreadIds, message: record };
}
