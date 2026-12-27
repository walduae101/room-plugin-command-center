import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  DEFAULT_MAX_CONCURRENT_SWARMS,
  MAX_ACTIVE_PROJECT_SEATS,
  MAX_CONCURRENT_SWARMS_CAP,
  buildNumberedAgentTabs,
  doOwnedPathsOverlap,
  getUnmetDependencies,
  isSeatVisibleInProject,
  resolveSeatRoleKey,
  type AgentMessageItem,
  type AgentMessageKind,
  type AgentSeat,
  type ProjectProfile,
  type SeatRoleIconKey,
  type TaskItem,
} from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import {
  ensureAgentSeatThread,
  ensureProjectGmThread,
  kickAutoSwarmQueue,
  publishSnapshot,
} from "./orchestrator";
import { redactSensitiveText } from "./redaction";

export const PEER_MSG_LIMIT_PER_WINDOW = 6;
export const PEER_MSG_WINDOW_MS = 10 * 60 * 1000;
export const MAX_PEER_MSG_HOP_DEPTH = 3;
export const GM_SUPERVISION_COOLDOWN_MS = 10 * 60 * 1000;
export const SEAT_WAKE_COOLDOWN_MS = 8 * 60 * 1000;

const lastGmSupervisionAtByProject = new BoundedMap<string, number>(500);
const lastSeatWakeAtByKey = new BoundedMap<string, number>(500);
let teamOrchestratorDisposed = false;

export const MAX_GLOBAL_CONCURRENT_SENDS = 4;
const MAX_COALESCED_MSGS_PER_THREAD = 4;
const MAX_COALESCED_CHARS_PER_THREAD = 2800;

type PendingSerializedSend = {
  mode: "auto" | "steer";
  texts: string[];
  resolvers: Array<(ok: boolean) => void>;
};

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
  const clean = wireText.trim();
  if (!clean || typeof room.sdk?.threads?.send !== "function") {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const existing = pendingSendByThread.get(threadId);
    if (existing) {
      if (!existing.texts.includes(clean)) {
        if (existing.texts.length >= MAX_COALESCED_MSGS_PER_THREAD) {
          resolve(false);
          return;
        }
        existing.texts.push(clean);
      }
      if (mode === "steer") existing.mode = "steer";
      existing.resolvers.push(resolve);
      return;
    }

    pendingSendByThread.set(threadId, {
      mode,
      texts: [clean],
      resolvers: [resolve],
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
      const batch = pendingSendByThread.get(threadId)!;
      pendingSendByThread.delete(threadId);
      const joined =
        batch.texts.length === 1
          ? batch.texts[0]!
          : batch.texts
              .map((t, i) => `--- Message ${i + 1}/${batch.texts.length} ---\n${t}`)
              .join("\n\n");
      const bounded =
        joined.length > MAX_COALESCED_CHARS_PER_THREAD
          ? `${joined.slice(0, MAX_COALESCED_CHARS_PER_THREAD - 3)}...`
          : joined;
      let ok = false;
      await acquireGlobalSendSlot();
      if (teamOrchestratorDisposed) {
        releaseGlobalSendSlot();
        for (const r of batch.resolvers) r(false);
        break;
      }
      try {
        await room.sdk.threads.send({
          threadId,
          mode: batch.mode,
          input: [{ type: "text", text: bounded, mentions: [] }],
        });
        ok = true;
      } catch {
        ok = false;
      } finally {
        releaseGlobalSendSlot();
      }
      for (const r of batch.resolvers) r(ok);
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
  lastSeatWakeAtByKey.clear();
  for (const batch of pendingSendByThread.values()) {
    for (const r of batch.resolvers) r(false);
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

const SPECIALIST_TEMPLATES: readonly SpecialistTemplate[] = [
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
  const combinedCorpus = [
    project.ultimateGoal,
    ...unfinished.map((t) => `${t.title} ${t.targetOutcome}`),
  ].join("\n");

  // 1) Missing domain specialist roles matching project goal / open tasks
  for (const tpl of SPECIALIST_TEMPLATES) {
    if (remainingBudget <= 0) break;
    if (existingKeys.has(tpl.roleKey)) continue;
    if (!tpl.pattern.test(combinedCorpus)) continue;
    const matchedTask = unfinished.find((t) =>
      tpl.pattern.test(`${t.title} ${t.targetOutcome}`),
    );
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
      : inferRoleKeyFromText(`${t.title} ${t.targetOutcome}`);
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
  db: CommandCenterDb,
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
  const taskById = new Map(projectTasks.map((t) => [t.id, t]));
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

    const activeDoing = projectTasks.filter(
      (t) => t.stage === "doing" && t.ownerKind === "agent",
    );
    const backlogReady = projectTasks
      .filter(
        (t) =>
          t.stage === "backlog" &&
          t.ownerKind === "agent" &&
          getUnmetDependencies(t, taskById).length === 0,
      )
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

    for (const task of backlogReady) {
      const taskPaths = task.ownedPaths ?? [];
      if (
        taskPaths.length > 0 &&
        activeDoing.some(
          (a) => !a.environmentId && doOwnedPathsOverlap(taskPaths, a.ownedPaths ?? []),
        )
      ) {
        continue;
      }
      const desiredRole = inferRoleKeyFromText(`${task.title} ${task.targetOutcome}`);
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
  db: CommandCenterDb,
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
  const humanEscalatedTaskIds = new Set(
    snap0.escalations
      .filter((e) => e.projectId === projectId && e.level === "human")
      .map((e) => e.taskId),
  );
  const actionable = projectTasks0.filter((t) => {
    if (t.ownerKind !== "agent") return false;
    if (t.stage === "done" || t.stage === "blocked") return false;
    if (db.findOpenTakeoverByTask(t.id)) return false;
    if (humanEscalatedTaskIds.has(t.id)) return false;
    if (t.stage === "review" && t.reviewLane === "owner") return false;
    if (t.stage === "backlog" && getUnmetDependencies(t, taskById0).length > 0) return false;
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
  if (unfinishedFallback.length === 0) {
    return { hiredSeatIds: [], awakenedSeatIds: [], gmWoken: false, kickedTaskIds: [] };
  }

  const staffing = await ensureTeamStaffingForProject(room, db, projectId);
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
  if (
    gmThreadId &&
    (opts?.force || now - lastSup >= GM_SUPERVISION_COOLDOWN_MS)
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
        "Check hq_team_status and peer progress via hq_read_agent_chat. Review any pending tasks (hq_gm_review_task), hire missing/numbered specialist roles via hq_hire_project_agent (allowMultipleOfRole=true) if parallel work waits, ensure no two seats overlap on ownedPaths, and dispatch/coordinate agents via hq_message_agent so all roles stay productively occupied.",
      ]
        .filter(Boolean)
        .join("\n");
      const ok = await enqueueSerializedThreadSend(room, gmThreadId, supervisionText, "auto");
      if (ok) {
        gmWoken = true;
        db.logActivity({
          projectId,
          taskId: null,
          actorSeatId: "seat_gm",
          kind: "gm_team_supervision_sent",
          summary: `Woke Project GM to supervise ${tabs.length} seat(s) (${doing}/${cap} doing, ${review} review, ${backlog} backlog).`,
        });
      } else {
        room.log.warn(`GM team supervision send failed for ${projectId}`);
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

/**
 * Returns structured status of every active numbered seat, active ownedPaths locks,
 * ready backlog tasks, and latest peer messages for `projectId`.
 */
export function buildProjectTeamStatus(
  db: CommandCenterDb,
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

  return {
    projectId,
    projectName: project.name,
    autonomyMode: project.autonomyMode,
    maxConcurrentSwarms: project.maxConcurrentSwarms,
    requesterSeatId: requesterSeatId ?? null,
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
    recentMessages: messages,
    recentOwnerDirectives: db.listOwnerDirectives({ projectId, limit: 10 }),
  };
}

/**
 * Safely reads the latest output/transcript from a peer agent seat's persistent
 * thread, active task thread, or the Project GM thread inside the SAME project only.
 */
export async function readPeerAgentChat(
  room: RoomPluginApi,
  db: CommandCenterDb,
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
    return {
      ok: true,
      projectId: input.projectId,
      target: "project_gm",
      seatThreadId: project.gmThreadId,
      activeTaskThreadId: null,
      excerpt: tail || "(no GM output captured yet)",
      messages: db.listAgentMessages({ projectId: input.projectId, seatId: "seat_gm", limit: 8 }),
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

  return {
    ok: true,
    projectId: input.projectId,
    target: targetSeat.id,
    seatThreadId: seatThreadRec?.threadId ?? null,
    activeTaskThreadId: activeTask?.activeThreadId ?? null,
    excerpt: excerpt || "(no output captured yet)",
    messages: db.listAgentMessages({
      projectId: input.projectId,
      seatId: targetSeat.id,
      limit: 8,
    }),
  };
}

/**
 * Persists and immediately delivers an inter-agent message (Decision 2. أ),
 * strictly enforcing project isolation, secret redaction, and anti-ping-pong
 * limits (`6 msgs / pair / 10m`, max hop depth `3`).
 */
export async function sendInterAgentMessage(
  room: RoomPluginApi,
  db: CommandCenterDb,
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
  const cleanBody = redactSensitiveText(input.body.trim()).slice(0, 1400);
  if (!cleanBody) {
    return { ok: false, reason: "EMPTY_MESSAGE", deliveredThreadIds: [] };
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
    "Command Center";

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
        const scope = s.scope === "project" && s.projectId ? s.projectId : input.projectId;
        const existing = db.getAgentSeatThread(s.id, scope);
        if (existing?.threadId) {
          recipientThreadIds.push(existing.threadId);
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
      const ensured = await ensureAgentSeatThread(room, db, {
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

  db.logActivity({
    projectId: input.projectId,
    taskId: input.taskId ?? null,
    actorSeatId: input.fromSeatId ?? null,
    kind: kind === "broadcast" ? "team_broadcast" : "team_message",
    summary: `${senderLabel} -> ${isTargetGm ? "Project GM" : (targetSeat?.name ?? "All agents")}: ${cleanBody.slice(0, 120)}`,
  });
  publishSnapshot(room, db);

  return {
    ok: true,
    message: record,
    deliveredThreadIds,
  };
}
