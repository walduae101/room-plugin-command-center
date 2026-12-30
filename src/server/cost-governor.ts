import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { isolated } from "../shared/isolated";
import { DEFAULT_PROJECT_BUDGET_POLICY, isBudgetPause, type ProjectBudgetPolicy, type ProjectProfile } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { goOnAfterPause, publishSnapshot, scheduleAutoSwarmKick, stopProjectAgents } from "./orchestrator";
import { sendPhonePushAlert } from "./phone-push";
import { localDayKey } from "../shared/local-day";
import { redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";

const softAlertedDays = new BoundedMap<string, string>(500);
const supportUsageScannedAt = new BoundedMap<string, number>(500);
/** The last sign of life of a chat whose use is counted up to then. */
const supportUsageCountedTo = new BoundedMap<string, number>(1000);
const SUPPORT_USAGE_SCAN_COOLDOWN_MS = 5 * 60 * 1000;

export function clearCostGovernorState(): void {
  softAlertedDays.clear();
  supportUsageScannedAt.clear();
  supportUsageCountedTo.clear();
}

/** Whether the daily limit stops the project now. The pause, its end and the owner's resume all ask here. */
export function isDailyBudgetUsedUp(
  db: ExecutiveCenterDb,
  project: ProjectProfile,
  now = Date.now(),
): boolean {
  const policy = project.budgetPolicy;
  return Boolean(
    policy?.hardPauseOnCap &&
      policy.dailyTokenLimit &&
      policy.resumedOn !== localDayKey(now) &&
      (db.getCostSummary(project.projectId, now).budgetUsedPct ?? 0) >= 100,
  );
}

type LimitChange = { budgetPolicy?: Partial<ProjectBudgetPolicy>; scheduledQaIntervalHours?: number };

/**
 * Saves what he has set about the daily limit and the regular checks, and answers with how it was. With `ifStill`
 * it takes an earlier press back: only what still is as that press had set it.
 */
export function changeDailyLimit(
  db: ExecutiveCenterDb,
  projectId: string,
  wanted: LimitChange,
  ifStill?: LimitChange,
): LimitChange & { ifStill: LimitChange } {
  const valuesOf = (project: ProjectProfile | null) => ({
    ...DEFAULT_PROJECT_BUDGET_POLICY,
    resumedOn: "",
    ...project?.budgetPolicy,
    hours: project?.scheduledQaIntervalHours ?? 0,
  });
  const was = valuesOf(db.getProject(projectId));
  const policy = { ...wanted.budgetPolicy };
  // A limit that he sets now holds today as well, also after he had let the project go on in spite of the last one.
  if (!ifStill && was.resumedOn && (policy.dailyTokenLimit || policy.hardPauseOnCap)) policy.resumedOn = "";
  const keys = (Object.keys(policy) as Array<keyof ProjectBudgetPolicy>).filter(
    (key) => !ifStill || was[key] === ifStill.budgetPolicy?.[key],
  );
  const setsHours = wanted.scheduledQaIntervalHours !== undefined && (!ifStill || was.hours === ifStill.scheduledQaIntervalHours);
  const now = valuesOf(
    db.updateProjectProfile({
      projectId,
      ...(keys.length > 0 ? { budgetPolicy: Object.fromEntries(keys.map((key) => [key, policy[key]])) } : {}),
      ...(setsHours ? { scheduledQaIntervalHours: wanted.scheduledQaIntervalHours } : {}),
    }),
  );
  const changed = (values: typeof was): LimitChange => ({
    ...(keys.length > 0 ? { budgetPolicy: Object.fromEntries(keys.map((key) => [key, values[key]])) } : {}),
    ...(setsHours ? { scheduledQaIntervalHours: values.hours } : {}),
  });
  return { ...changed(was), ifStill: changed(now) };
}

/** The owner lets a project go on although its budget is used up: that counts for the rest of this day. */
export function overrideDailyBudget(db: ExecutiveCenterDb, projectId: string, now = Date.now()): void {
  const project = db.getProject(projectId);
  if (project && isDailyBudgetUsedUp(db, project, now)) {
    db.updateProjectProfile({ projectId, budgetPolicy: { resumedOn: localDayKey(now) } });
  }
}

/**
 * Stops a project whose daily limit is used up and tells the owner why. False when the limit does not stop it.
 * It is paused before anything here is awaited.
 */
export async function stopForBudget(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  {
    finishedTaskId = null,
    threadId = null,
    now = Date.now(),
    isHere = false,
  }: {
    /** The task whose turn has just ended, if it was one. */
    finishedTaskId?: string | null;
    threadId?: string | null;
    now?: number;
    /** He has just set the limit himself and sees on the page what it does. */
    isHere?: boolean;
  } = {},
): Promise<boolean> {
  const project = db.getProject(projectId);
  if (!project || project.pausedByOwner || project.status === "completed" || !isDailyBudgetUsedUp(db, project, now)) return false;
  const say = sayInBoardLanguage(db);
  const pct = db.getCostSummary(projectId, now).budgetUsedPct ?? 0;
  const until = say(
    "يُستأنف العمل مع بداية يوم جديد أو عند رفع الحد.",
    "Work goes on with a new day or when you raise the limit.",
  );
  db.logActivity({
    projectId,
    taskId: finishedTaskId,
    actorSeatId: null,
    kind: "budget_cap_reached",
    summary: say(
      `نفدت ميزانية اليوم (${pct}%)، فتوقف المشروع تلقائيًا. ${until}`,
      `Today's budget is used up (${pct}%), so the project was paused automatically. ${until}`,
    ),
  });
  pauseForBudget(room, db, projectId, finishedTaskId);
  if (isHere) return true;
  sendScreenNotice(room, {
    key: null,
    kind: "escalation",
    projectId,
    projectName: project.name,
    taskId: finishedTaskId,
    title: say("نفدت ميزانية اليوم، فتوقف المشروع", "Today's budget is used up, so the project is paused"),
    reason: until,
    createdAt: now,
  });
  await sendPhonePushAlert(room, db, {
    category: "escalation",
    about: { kind: "budget", id: projectId },
    threadId,
    title: say(
      `توقف ${isolated(project.name)}: نفدت ميزانية اليوم`,
      `${isolated(project.name)} paused: today's budget is used up`,
    ),
    text: until,
    now,
  });
  return true;
}

/** Pauses a project whose daily budget is used up. The pause is not the owner's, and it ends by itself. */
function pauseForBudget(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  finishedTaskId: string | null,
): void {
  const say = sayInBoardLanguage(db);
  db.updateProjectProfile({ projectId, pausedByOwner: true, pauseReason: "budget" });
  const note = say(
    "توقف عامل هذه الخطوة قبل أن ينهيها لأن ميزانية اليوم نفدت. راجع ما أنجزه أولاً ثم أكمل منه.",
    "The worker of this step was stopped before it finished because the daily budget was used up. Check what it already did first, then continue from there.",
  );
  // Stopping takes many seconds for each chat, and neither the event of a turn nor the watchdog waits for it.
  void stopProjectAgents(room, db, projectId, note, finishedTaskId)
    .then((count) => {
      if (count > 0) {
        db.logActivity({
          projectId,
          taskId: null,
          actorSeatId: null,
          kind: "budget_agents_stopped",
          summary: say(
            `عدد الوكلاء الذين أُوقفوا لأن ميزانية اليوم نفدت: ${count}. تكمل أعمالهم حين تتاح الميزانية.`,
            `Agents stopped because today's budget is used up: ${count}. Their work goes on when there is budget again.`,
          ),
        });
      }
      publishSnapshot(room, db);
    })
    .catch((err) =>
      room.log.warn(
        `Not all agents of ${projectId} could be stopped for its budget: ${redactSensitiveText(String(err)).slice(0, 240)}`,
      ),
    );
}

/**
 * Lets a project go on when only its daily budget held it and that allows work again: a new day has begun, or
 * the limit was raised or removed. Every other pause stays.
 */
export function endBudgetPause(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  now = Date.now(),
): boolean {
  const project = db.getProject(projectId);
  if (!project || project.hidden || !isBudgetPause(project) || isDailyBudgetUsedUp(db, project, now)) {
    return false;
  }
  db.updateProjectProfile({ projectId, pausedByOwner: false });
  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: null,
    kind: "project_resumed",
    summary: sayInBoardLanguage(db)(
      "تسمح الميزانية اليومية بالعمل من جديد، فاستُؤنف المشروع تلقائيًا.",
      "The daily budget allows work again, so the project goes on by itself.",
    ),
  });
  goOnAfterPause(room, db, projectId);
  scheduleAutoSwarmKick(room, db, projectId);
  return true;
}

/**
 * Records cumulative thread token usage in SQLite and enforces per-project daily
 * budget soft alerts (default 80%) and optional hard auto-pause (100%).
 */
export async function recordThreadUsageAndCheckBudget(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    projectId: string;
    /** The task whose turn has just ended, if it was one. */
    taskId?: string | null;
    threadId: string;
    modelKey?: string;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cachedTokens?: number;
    totalTokens: number;
    reportSeq?: number;
    startedAt?: number;
    now?: number;
  },
): Promise<{ softAlerted: boolean; hardPaused: boolean; budgetUsedPct: number | null }> {
  const now = input.now ?? Date.now();
  db.upsertThreadTokenUsage({
    ...input,
    updatedAt: now,
  });

  const project = db.getProject(input.projectId);
  const policy = project?.budgetPolicy;
  if (!project || !policy?.dailyTokenLimit || policy.dailyTokenLimit <= 0) {
    return { softAlerted: false, hardPaused: false, budgetUsedPct: null };
  }

  const summary = db.getCostSummary(project.projectId, now);
  const pct = summary.budgetUsedPct ?? 0;
  const ar = db.getLocale() === "ar";
  let softAlerted = false;
  const hardPaused = await stopForBudget(room, db, project.projectId, {
    finishedTaskId: input.taskId,
    threadId: input.threadId,
    now,
  });

  if (!hardPaused && !project.pausedByOwner && pct >= policy.softAlertPct) {
    const dayKey = localDayKey(now);
    const alertKey = `${project.projectId}:${dayKey}`;
    if (!softAlertedDays.has(alertKey)) {
      softAlertedDays.set(alertKey, dayKey);
      softAlerted = true;
      const willPause = policy.hardPauseOnCap && pct < 100;
      sendScreenNotice(room, {
        key: null,
        kind: "escalation",
        projectId: project.projectId,
        projectName: project.name,
        taskId: input.taskId ?? null,
        title: ar
          ? `استُهلك ${pct}% من ميزانية اليوم`
          : `${pct}% of today's budget is used`,
        reason: ar
          ? willPause ? "عندما تنفد يتوقف المشروع حتى الغد." : "يستمر العمل رغم ذلك."
          : willPause ? "When it is used up, the project pauses until tomorrow." : "The work goes on all the same.",
        createdAt: now,
      });
    }
  }

  return { softAlerted, hardPaused, budgetUsedPct: pct };
}

/** Which report of its chat this is, and for a chat that is not counted yet, when it first used tokens. */
async function placeInTime(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
  report: object,
): Promise<{ reportSeq?: number; startedAt?: number }> {
  const { seq } = report as { seq?: unknown };
  const reportSeq = typeof seq === "number" ? seq : undefined;
  if (db.hasThreadTokenUsage(threadId)) return { reportSeq };
  const [first] = await room.sdk.threads.events.list({
    threadId,
    order: "asc",
    limit: "1",
    types: ["thread/tokenUsage/updated"],
  });
  return { reportSeq, startedAt: first?.createdAt };
}

/**
 * Extracts the latest `thread/tokenUsage/updated` event from a thread log and records it.
 */
export async function extractAndRecordThreadTokenUsage(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
  threadId: string,
  deps?: {
    modelKey?: string;
  },
): Promise<boolean> {
  if (!threadId || typeof room.sdk?.threads?.events?.list !== "function") {
    return false;
  }
  const task = db.getTask(taskId);
  if (!task) return false;
  try {
    const rows = await room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "10",
      types: ["thread/tokenUsage/updated"],
    });
    const list = Array.isArray(rows) ? rows : [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const data = ((raw as { data?: unknown }).data ?? raw) as Record<string, unknown>;
      const usage = (data.tokenUsage ?? data) as Record<string, unknown>;
      const total = (usage.total ?? usage) as Record<string, unknown>;
      const totalTokens = Number(total.totalTokens ?? 0);
      if (Number.isFinite(totalTokens) && totalTokens > 0) {
        await recordThreadUsageAndCheckBudget(
          room,
          db,
          {
            projectId: task.projectId,
            taskId: task.id,
            threadId,
            modelKey: deps?.modelKey ?? "auto",
            inputTokens: Number(total.inputTokens ?? 0),
            outputTokens: Number(total.outputTokens ?? 0),
            reasoningTokens: Number(total.reasoningOutputTokens ?? 0),
            cachedTokens: Number(total.cacheReadInputTokens ?? total.cachedInputTokens ?? 0),
            totalTokens,
            ...(await placeInTime(room, db, threadId, raw)),
          },
        );
        return true;
      }
    }
  } catch {
    // Non-fatal in minimal test doubles.
  }
  return false;
}

/**
 * Tracks cumulative token usage on Project GM and persistent seat threads (rate-limited to 5m/thread)
 * so overnight cost visibility covers coordination overhead as well as worker threads. With
 * `activityAt`, a chat where nothing has happened since it was counted is not read again.
 */
export async function extractAndRecordSupportThreadTokenUsage(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  args: {
    projectId: string;
    threadId: string | null | undefined;
    modelKey?: string;
    now?: number;
    activityAt?: number | null;
  },
): Promise<boolean> {
  const threadId = args.threadId?.trim();
  if (!threadId || typeof room.sdk?.threads?.events?.list !== "function") {
    return false;
  }
  const now = args.now ?? Date.now();
  const prev = supportUsageScannedAt.get(threadId) ?? 0;
  if (now - prev < SUPPORT_USAGE_SCAN_COOLDOWN_MS) return false;
  const activityAt = args.activityAt ?? null;
  if (activityAt !== null && supportUsageCountedTo.get(threadId) === activityAt) return false;
  supportUsageScannedAt.set(threadId, now);
  if (activityAt !== null) supportUsageCountedTo.set(threadId, activityAt);
  try {
    const rows = await room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "6",
      types: ["thread/tokenUsage/updated"],
    });
    const list = Array.isArray(rows) ? rows : [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const data = ((raw as { data?: unknown }).data ?? raw) as Record<string, unknown>;
      const usage = (data.tokenUsage ?? data) as Record<string, unknown>;
      const total = (usage.total ?? usage) as Record<string, unknown>;
      const totalTokens = Number(total.totalTokens ?? 0);
      if (Number.isFinite(totalTokens) && totalTokens > 0) {
        await recordThreadUsageAndCheckBudget(
          room,
          db,
          {
            projectId: args.projectId,
            taskId: null,
            threadId,
            modelKey: args.modelKey ?? "support_thread",
            inputTokens: Number(total.inputTokens ?? 0),
            outputTokens: Number(total.outputTokens ?? 0),
            reasoningTokens: Number(total.reasoningOutputTokens ?? 0),
            cachedTokens: Number(total.cacheReadInputTokens ?? total.cachedInputTokens ?? 0),
            totalTokens,
            ...(await placeInTime(room, db, threadId, raw)),
            now,
          },
        );
        return true;
      }
    }
  } catch {
    // Non-fatal: it is read again next time.
    supportUsageCountedTo.delete(threadId);
  }
  return false;
}
