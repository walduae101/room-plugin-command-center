import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { isStagingOrPreviewDeploy } from "../shared/governance-policy";
import { findOwnerGate, OWN_COMPUTER_RULE, SIGNING_RULE } from "../shared/owner-gates";
import { asksOnlyToSign } from "./signing-request";
import {
  defaultCapabilityPolicyForMode,
  goesOnWithoutComputer,
  type PendingInteractionCategory,
  type PendingInteractionQuestion,
  type PendingInteractionSummary,
  type ProjectProfile,
} from "../shared/ui-model";
import { formatOwnerRulesForPrompt, formatSafetyRule } from "../shared/model";
import { BoundedMap } from "./bounded-map";
import {
  judgeApprovalSubject,
  judgeCommand,
  matterOfRequest,
  usableRoots,
  type ApprovalVerdict,
} from "./command-safety";
import { wrapUntrustedData } from "./prompt-guard";
import { inTurns } from "./in-turns";
import { mayBeAboutRights, readAsRights, RIGHTS_RULE } from "./proof-of-rights";
import type { ExecutiveCenterDb } from "./db";
import { completeWithAiServicesFailover } from "./critic";
import { ensureProjectGmThread, probeThreadLiveness } from "./orchestrator";
import { cleanFreeText, redactSensitiveText } from "./redaction";
import { keepFeedback } from "./task-start";
import { enqueueSerializedThreadSend } from "./team-orchestrator";
import { readThreadOverview, type ThreadOverview } from "./thread-overview";

/** As the agents sent them: what may be approved without the owner is judged on the unchanged text. */
const cachedById = new BoundedMap<string, PendingInteractionSummary>(500);

/** The whole request behind a permission card; the card itself shows a shortened command. */
type ApprovalRequest = { verdict: ApprovalVerdict; subject: string; reason: string };
const approvalById = new BoundedMap<string, ApprovalRequest>(500);

type Permissions = { network: { enabled: boolean | null } | null; fileSystem: { read: string[]; write: string[] } | null };

/** Cloudroom takes a yes only with exactly the permissions it asked for, and with none where it asked for none. */
function yesTo(interactionId: string, decision: "allow_once" | "allow_for_session") {
  const subject = JSON.parse(approvalById.get(interactionId)?.subject ?? "null") as {
    kind: string;
    permissions?: Permissions;
    sessionGrant?: Permissions | null;
  } | null;
  const asked = subject?.kind === "permission_grant" ? subject.permissions : decision === "allow_for_session" ? subject?.sessionGrant : null;
  return {
    decision,
    grantedPermissions: asked ? { fileSystem: asked.fileSystem, network: asked.network?.enabled ? { enabled: true } : null } : null,
  };
}

/** After this time without an answer from the GM the command is refused and the agent goes on. */
export const GM_PERMISSION_WAIT_MS = 10 * 60_000;
const MAX_REQUEST_CHARS = 4000;
/** Requests a GM is deciding, and since when. The owner is not asked meanwhile. */
const gmAskedAt = new BoundedMap<string, number>(500);
/** Requests for the owner's computer that he is not asked about -> whether the agent has heard that it goes on without. */
const goesOnWithout = new BoundedMap<string, boolean>(500);

export function clearInteractionBridgeState(): void {
  cachedById.clear();
  approvalById.clear();
  gmAskedAt.clear();
  goesOnWithout.clear();
}

function cachedInteractions(): PendingInteractionSummary[] {
  return [...cachedById.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/** The id under which the board knows an answer option: its value, unless that holds a secret. */
function optionIdOnBoard(id: string, index: number): string {
  return redactSensitiveText(id) === id ? id : `option ${index + 1}`;
}

function withoutSecrets(item: PendingInteractionSummary): PendingInteractionSummary {
  const questions = item.questions.map((q) => ({
    ...q,
    options: q.options.map((o, i) => ({ ...o, id: optionIdOnBoard(o.id, i) })),
  }));
  const asksTwice = item.category === "provider_approval" && approvalVerdict(item) === "owner";
  return cleanFreeText({ ...item, questions, ...(asksTwice ? { ownerGate: matterOfRequest(item.detail) } : {}) });
}

/** The requests the owner may answer. One that a GM is deciding, or that nobody asks him about, is not among them. */
export function listCachedPendingInteractions(
  projectId?: string | null,
): PendingInteractionSummary[] {
  return cachedInteractions()
    .filter((r) => !gmAskedAt.has(r.id) && !goesOnWithout.has(r.id) && (!projectId || r.projectId === projectId))
    .map(withoutSecrets);
}

/** A text that gets cut is cleaned first: half a token is no longer recognised as one. */
function cut(text: string, max: number): string {
  return text.length > max ? redactSensitiveText(text).slice(0, max) : text;
}

function summarizeApprovalSubject(subject: unknown): {
  title: string;
  detail: string;
  truncated: boolean;
} {
  if (!subject || typeof subject !== "object") {
    return { title: "Approval required", detail: "", truncated: false };
  }
  const s = subject as Record<string, unknown>;
  const kind = typeof s.kind === "string" ? s.kind : "";
  if (kind === "command") {
    const rawCmd = typeof s.command === "string" ? s.command : "";
    const truncated = rawCmd.length > 280;
    const cmd = cut(rawCmd, 280);
    const cwd = typeof s.cwd === "string" ? ` (${s.cwd})` : "";
    return {
      title: "Command approval",
      detail: `${cmd}${truncated ? " ...[truncated]" : ""}${cwd}`.trim(),
      truncated,
    };
  }
  if (kind === "file_change") {
    const rawScope = typeof s.writeScope === "string" ? s.writeScope : "";
    const files = Array.isArray(s.paths)
      ? s.paths.filter((p): p is string => typeof p === "string").join(", ")
      : typeof s.path === "string"
        ? s.path
        : "";
    const combined = [rawScope, files].filter(Boolean).join(" — ");
    return {
      title: "File change approval",
      detail: combined.slice(0, 280),
      truncated: combined.length > 280 || !combined,
    };
  }
  if (kind === "tool_use") {
    const tool = typeof s.tool === "string" ? s.tool : "tool";
    let argText = "";
    if (s.args !== undefined) {
      try {
        argText = JSON.stringify(s.args);
      } catch {
        argText = "[unserializable]";
      }
    } else if (s.input !== undefined) {
      try {
        argText = JSON.stringify(s.input);
      } catch {
        argText = "[unserializable]";
      }
    }
    const detail = argText ? `${tool}: ${argText}` : tool;
    return {
      title: `Tool approval: ${tool}`.slice(0, 320),
      detail: cut(detail, 280),
      truncated: detail.length > 280,
    };
  }
  if (kind === "permission_grant") {
    const toolName = typeof s.toolName === "string" ? s.toolName : "session access";
    return {
      title: "Permission grant",
      detail: toolName.slice(0, 240),
      truncated: toolName.length > 240,
    };
  }
  if (kind === "plan") {
    const rawPlan = typeof s.plan === "string" ? s.plan : "";
    return {
      title: "Plan approval",
      detail: cut(rawPlan, 320),
      truncated: rawPlan.length > 320,
    };
  }
  return { title: "Approval required", detail: kind.slice(0, 200), truncated: kind.length > 200 };
}

/** What the agent may do from then on, besides what it asks for now, if he allows it for the whole chat. */
function coveredInWholeChat(subject: unknown, ar: boolean): string {
  const grant = (subject as { sessionGrant?: Permissions | null } | null)?.sessionGrant;
  const folders = new Set([...(grant?.fileSystem?.read ?? []), ...(grant?.fileSystem?.write ?? [])]);
  const covered = [...(grant?.network?.enabled ? [ar ? "الإنترنت" : "the internet"] : []), ...folders];
  if (covered.length === 0) return "";
  return ar ? `لهذه المحادثة كلها يشمل أيضاً: ${covered.join("، ")}` : `For this whole chat it also covers: ${covered.join(", ")}`;
}

/**
 * Classifies a raw Cloudroom `PendingInteraction` row into a browser-safe summary.
 * Returns null for non-pending rows.
 */
export function classifyPendingInteraction(
  raw: unknown,
  meta: {
    threadId: string;
    taskId: string | null;
    projectId: string | null;
    taskTitle: string | null;
  },
  ar = false,
): PendingInteractionSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.status !== "pending") return null;
  const id = typeof r.id === "string" ? r.id : "";
  if (!id) return null;

  const origin =
    r.origin && typeof r.origin === "object"
      ? (r.origin as Record<string, unknown>)
      : null;
  const payload =
    r.payload && typeof r.payload === "object"
      ? (r.payload as Record<string, unknown>)
      : null;
  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
      ? r.createdAt
      : Date.now();
  const expiresAt =
    typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt)
      ? r.expiresAt
      : null;

  // 1) Official Computer Use approval interaction
  if (
    origin?.kind === "plugin" &&
    origin.pluginId === "computer-use" &&
    origin.rendererId === "computer-use-approval"
  ) {
    const data =
      payload?.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : {};
    const appObj =
      data.app && typeof data.app === "object"
        ? (data.app as Record<string, unknown>)
        : null;
    const appName =
      typeof appObj?.name === "string"
        ? appObj.name
        : typeof data.app === "string"
          ? data.app
          : "desktop app";
    const tool = typeof data.tool === "string" ? data.tool : "";
    const purpose = typeof data.purpose === "string" ? data.purpose : "";
    const detailParts = [
      `App: ${appName}`,
      tool ? `Tool: ${tool}` : "",
      purpose ? `Purpose: ${purpose}` : "",
    ].filter(Boolean);
    return {
      id,
      threadId: meta.threadId,
      taskId: meta.taskId,
      projectId: meta.projectId,
      taskTitle: meta.taskTitle,
      category: "computer_use_approval",
      pluginId: "computer-use",
      rendererId: "computer-use-approval",
      title:
        typeof payload?.title === "string" && payload.title
          ? cut(payload.title, 200)
          : "Allow this thread to use Computer Use?",
      detail: cut(detailParts.join(" · "), 600),
      availableDecisions: ["thread", "always", "deny"],
      questions: [],
      createdAt,
      expiresAt,
    };
  }

  // 2) Provider approval (command, file_change, permission_grant, tool_use, plan)
  if (payload?.kind === "approval") {
    const summ = summarizeApprovalSubject(payload.subject);
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    const rawDecisions = Array.isArray(payload.availableDecisions)
      ? payload.availableDecisions.map((d) => String(d))
      : ["allow_once", "allow_for_session", "deny"];
    const combinedDetail = [summ.detail, reason, coveredInWholeChat(payload.subject, ar)].filter(Boolean).join(" — ");
    return {
      id,
      threadId: meta.threadId,
      taskId: meta.taskId,
      projectId: meta.projectId,
      taskTitle: meta.taskTitle,
      category: "provider_approval",
      pluginId: null,
      rendererId: null,
      title: summ.title.slice(0, 320),
      detail: cut(combinedDetail, 600),
      commandTruncated: summ.truncated || combinedDetail.length > 600,
      availableDecisions: rawDecisions.slice(0, 6).map((d) => d.slice(0, 80)),
      questions: [],
      createdAt,
      expiresAt,
    };
  }

  // 3) Provider user_question
  if (payload?.kind === "user_question" && Array.isArray(payload.questions)) {
    const questions: PendingInteractionQuestion[] = payload.questions
      .slice(0, 8)
      .map((q) => {
        const qObj = (q ?? {}) as Record<string, unknown>;
        const opts = Array.isArray(qObj.options)
          ? qObj.options.slice(0, 10).map((o) => {
              const oObj = (o ?? {}) as Record<string, unknown>;
              return {
                id: String(oObj.value ?? oObj.label ?? "").slice(0, 160),
                label: cut(String(oObj.label ?? oObj.value ?? ""), 200),
                ...(typeof oObj.description === "string"
                  ? { description: cut(oObj.description, 200) }
                  : {}),
              };
            })
          : [];
        return {
          id: String(qObj.id ?? "").slice(0, 160),
          prompt: cut(String(qObj.prompt ?? ""), 500),
          allowFreeText: qObj.allowFreeText !== false,
          multiSelect: Boolean(qObj.multiSelect),
          options: opts,
        };
      })
      .filter((q) => q.id && q.prompt);
    return {
      id,
      threadId: meta.threadId,
      taskId: meta.taskId,
      projectId: meta.projectId,
      taskTitle: meta.taskTitle,
      category: "user_question",
      pluginId: null,
      rendererId: null,
      title: cut(questions[0]?.prompt ?? "", 160) || (ar ? "سؤال من الوكيل" : "Agent question"),
      detail:
        questions.length > 1
          ? ar ? `أسئلة تنتظر ردك: ${questions.length}` : `Questions waiting for your answer: ${questions.length}`
          : "",
      availableDecisions: [],
      questions,
      createdAt,
      expiresAt,
    };
  }

  // 4) Other plugin interactive cards (e.g. secrets, browser setup, deepapi-consent)
  if (origin?.kind === "plugin") {
    return {
      id,
      threadId: meta.threadId,
      taskId: meta.taskId,
      projectId: meta.projectId,
      taskTitle: meta.taskTitle,
      category: "plugin_interactive",
      pluginId: typeof origin.pluginId === "string" ? origin.pluginId : null,
      rendererId: typeof origin.rendererId === "string" ? origin.rendererId : null,
      title:
        typeof payload?.title === "string" && payload.title
          ? cut(payload.title, 200)
          : `Action required (${String(origin.pluginId ?? "plugin")})`,
      detail: `Open the thread pane to finish this ${String(origin.pluginId ?? "plugin").slice(0, 80)} step.`.slice(0, 600),
      availableDecisions: [],
      questions: [],
      createdAt,
      expiresAt,
    };
  }

  return null;
}

function replaceThreadCache(
  threadId: string,
  items: PendingInteractionSummary[],
): void {
  for (const [id, entry] of cachedById.entries()) {
    if (entry.threadId === threadId) {
      cachedById.delete(id);
    }
  }
  for (const item of items) {
    cachedById.set(item.id, item);
  }
}

async function workFoldersOfThread(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
  projectId: string | null,
): Promise<string[]> {
  let own: string | null = null;
  try {
    const thread = await room.sdk.threads.get({ threadId });
    if (thread?.environmentId) {
      const environment = await room.sdk.environments.get({ environmentId: thread.environmentId });
      own = (environment as { path?: string | null } | null)?.path ?? null;
    }
  } catch {
    // Without its worktree only the project's own folder counts as inside.
  }
  return usableRoots([projectId ? db.getProject(projectId)?.sourcePath : null, own]);
}

async function readApprovalRequests(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
  projectId: string | null,
  rows: readonly unknown[],
): Promise<void> {
  const open = rows.flatMap((row) => {
    const r = row as { id?: unknown; status?: unknown; payload?: { kind?: unknown; subject?: unknown; reason?: unknown }; origin?: { providerId?: unknown } } | null;
    return r?.status === "pending" && typeof r.id === "string" && r.payload?.kind === "approval" && !approvalById.has(r.id)
      ? [{ id: r.id, subject: r.payload.subject, reason: typeof r.payload.reason === "string" ? r.payload.reason : "", providerId: String(r.origin?.providerId ?? "") }]
      : [];
  });
  if (open.length === 0) return;
  const roots = await workFoldersOfThread(room, db, threadId, projectId);
  for (const { id, subject, reason, providerId } of open) {
    approvalById.set(id, {
      verdict: judgeApprovalSubject(subject, reason, { roots, providerId }),
      subject: JSON.stringify(subject ?? null),
      reason,
    });
  }
}

export async function syncThreadPendingInteractions(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
): Promise<PendingInteractionSummary[]> {
  if (!threadId || typeof room.sdk?.threads?.interactions?.list !== "function") {
    return [];
  }
  const task = db.findTaskByThreadId(threadId);
  let projectId: string | null = task?.projectId ?? null;
  if (!projectId) {
    const snap = db.getSnapshot();
    const gmProj = snap.projects.find(
      (p) => p.gmThreadId === threadId || p.projectGmOpsThreadId === threadId,
    );
    if (gmProj) {
      projectId = gmProj.projectId;
    } else {
      const seatThread = (snap.seatThreads ?? []).find((st) => st.threadId === threadId);
      projectId = seatThread?.projectId ?? null;
    }
  }
  try {
    const list = await room.sdk.threads.interactions.list({ threadId });
    const arr = Array.isArray(list) ? list : [];
    await readApprovalRequests(room, db, threadId, projectId, arr);
    const about = { threadId, taskId: task?.id ?? null, projectId, taskTitle: task?.title ?? null };
    const ar = db.getLocale() === "ar";
    const mapped = arr
      .map((row) => classifyPendingInteraction(row, about, ar))
      .filter((x): x is PendingInteractionSummary => x !== null);
    replaceThreadCache(threadId, mapped);
    return mapped;
  } catch {
    return [];
  }
}

/** `chats` is the list of this check; without it the list is read here. */
export async function syncAllActivePendingInteractions(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  chats?: ThreadOverview | null,
): Promise<PendingInteractionSummary[]> {
  if (typeof room.sdk?.threads?.interactions?.list !== "function") {
    return listCachedPendingInteractions();
  }
  chats ??= await readThreadOverview(room);
  const snap = db.getSnapshot();
  const threadIds = new Set<string>();
  for (const t of snap.tasks) {
    if (t.activeThreadId && (t.stage === "doing" || t.stage === "review")) {
      threadIds.add(t.activeThreadId);
    }
  }
  if (snap.gmThreadId) threadIds.add(snap.gmThreadId);
  for (const p of snap.projects) {
    if (p.gmThreadId) threadIds.add(p.gmThreadId);
    if (p.projectGmOpsThreadId) threadIds.add(p.projectGmOpsThreadId);
  }
  for (const st of snap.seatThreads ?? []) {
    if (st.threadId) threadIds.add(st.threadId);
  }
  for (const id of [...cachedById.keys()]) {
    const entry = cachedById.get(id);
    if (entry && !threadIds.has(entry.threadId)) {
      cachedById.delete(id);
    }
  }
  const hadOne = new Set([...cachedById.values()].map((entry) => entry.threadId));
  for (const tid of threadIds) {
    if (chats?.get(tid)?.hasPendingInteraction === false && !hadOne.has(tid)) continue;
    await syncThreadPendingInteractions(room, db, tid);
  }
  return listCachedPendingInteractions();
}

/** What the record says about a decision, in the words of its button. */
const DECIDED: Record<string, readonly [en: string, ar: string]> = {
  allow_once: ["Allowed once", "سُمح مرة واحدة"],
  allow_for_session: ["Allowed for the session", "سُمح للجلسة"],
  thread: ["Computer use allowed for the session", "سُمح للجلسة باستخدام الجهاز"],
  always: ["Computer use always allowed", "سُمح دائمًا باستخدام الجهاز"],
  deny: ["Refused", "رُفض"],
};

export async function respondToPendingInteraction(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    threadId: string;
    interactionId: string;
    category: PendingInteractionCategory;
    decision?: string;
    answers?: Record<string, { selected: string[]; freeText?: string }>;
  },
): Promise<{ ok: boolean }> {
  // Right after a restart his page still shows a request that is not known here yet.
  if (!cachedById.has(input.interactionId)) await syncThreadPendingInteractions(room, db, input.threadId);
  const existing = cachedById.get(input.interactionId) ?? null;
  if (existing) {
    if (existing.threadId !== input.threadId || existing.category !== input.category) {
      throw new Error("Interaction metadata mismatch.");
    }
  }

  if (input.category === "computer_use_approval") {
    if (
      input.decision !== "thread" &&
      input.decision !== "always" &&
      input.decision !== "deny"
    ) {
      throw new Error("Invalid Computer Use approval decision.");
    }
    await room.sdk.threads.interactions.respond({
      threadId: input.threadId,
      interactionId: input.interactionId,
      value: { decision: input.decision },
    });
  } else if (input.category === "provider_approval") {
    if (
      input.decision !== "allow_once" &&
      input.decision !== "allow_for_session" &&
      input.decision !== "deny"
    ) {
      throw new Error("Invalid provider approval decision.");
    }
    await room.sdk.threads.interactions.resolve({
      threadId: input.threadId,
      interactionId: input.interactionId,
      resolution: input.decision === "deny" ? { decision: "deny" } : yesTo(input.interactionId, input.decision),
    });
  } else if (input.category === "user_question") {
    if (!input.answers || Object.keys(input.answers).length === 0) {
      throw new Error("At least one answer is required for user_question.");
    }
    const answers = Object.fromEntries(
      Object.entries(input.answers).map(([questionId, answer]) => {
        const options = existing?.questions.find((q) => q.id === questionId)?.options ?? [];
        const selected = answer.selected.map(
          (id) => options.find((o, i) => optionIdOnBoard(o.id, i) === id)?.id ?? id,
        );
        return [questionId, { ...answer, selected }];
      }),
    );
    await room.sdk.threads.interactions.resolve({
      threadId: input.threadId,
      interactionId: input.interactionId,
      resolution: { kind: "user_answer", answers },
    });
  } else {
    throw new Error(
      "Interactive plugin cards must be completed directly in the thread pane.",
    );
  }

  cachedById.delete(input.interactionId);
  const decided = input.category === "user_question" ? undefined : DECIDED[input.decision ?? ""];
  const [en, ar] = decided ?? ["Answered", "أُجيب عن السؤال"];
  const about = decided ? existing?.detail : existing?.title;
  db.logActivity({
    projectId: existing?.projectId ?? null,
    taskId: existing?.taskId ?? null,
    actorSeatId: null,
    kind: "interaction_resolved",
    summary: `${db.viaLocalCall(en, ar)}${about ? `: ${about}` : ""}`,
  });
  const answers = Object.entries(input.answers ?? {}).map(([questionId, { selected, freeText }]) => {
    const question = existing?.questions.find((q) => q.id === questionId);
    const chosen = (question?.options ?? []).filter((o, i) => selected.includes(optionIdOnBoard(o.id, i))).map((o) => o.label);
    return { question: question?.prompt ?? "Question", chosen: chosen.join(", "), hasWritten: Boolean(freeText?.trim()) };
  });
  const said = ({ chosen, hasWritten }: (typeof answers)[number]) =>
    [chosen, hasWritten || !chosen ? `(He ${chosen ? "also wrote something with it" : "answered in writing"}. What he wrote is not here: whatever depends on it is new to him.)` : ""]
      .filter(Boolean)
      .join(" ");
  // Only the decision, never what was typed: that may be a secret. The agent waits for it, so no manager
  // is woken; they read it with the other directives.
  db.recordOwnerDirective({
    projectId: existing?.projectId ?? null,
    taskId: existing?.taskId ?? null,
    sourceKind: "prompt",
    sourceId: input.interactionId,
    actionKind: "prompt_answer",
    summary: `${en}${about ? `: ${about}` : ""}`,
    hisWords: decided ? en : answers.map(said).join("\n"),
    details: answers.map(({ question, chosen, hasWritten }) => `${question} -> ${chosen ? `${chosen}${hasWritten ? ", and something in writing" : ""}` : "answered in writing"}`).join("\n"),
  });
  return { ok: true };
}

/* ── Autonomous Overnight Interaction Auto-Resolver ─────────────────────── */

const SENSITIVE_COMPUTER_USE_RE =
  /\b(password|passcode|keychain|credential\s*manager|wallet|bank|billing|payment|uac|administrator|regedit|cmdkey|bitlocker|apple\s*id|2fa|otp|captcha|recaptcha|turnstile)\b|كلمة\s+(?:المرور|السر)|رمز\s+(?:تحقق|التحقق)|بطاقة\s+ائتمان|فوترة|دفع\s+مالي/i;

/** What only the owner can type in or prove. Decisions about money, releases or law: `findOwnerGate`. */
const SENSITIVE_QUESTION_RE =
  /\b(2fa|otp|captcha|recaptcha|turnstile|password|passcode|pin\s+code|secret\s+key|api\s*key|credit\s*card|cvv|ssh\s*key|signing\s*key|keystore)\b|رمز\s+(?:تحقق|التحقق|مرور|سري)|كلمة\s+(?:المرور|السر)|مفتاح\s+(?:توقيع|سري|api)|بطاقة\s+ائتمان|كابتشا/i;

/** Instead of an answer to "may I sign the app?". */
const SIGNING_ANSWER = `None of your choices was picked, and this allows nothing but signing. ${SIGNING_RULE}`;

const AUTO_ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          questionId: { type: "string" },
          selected: { type: "array", items: { type: "string" } },
          freeText: { type: "string" },
        },
        required: ["questionId", "selected", "freeText"],
      },
    },
  },
  required: ["answers"],
} as const;

function approvalVerdict(item: PendingInteractionSummary): ApprovalVerdict {
  const known = approvalById.get(item.id)?.verdict;
  if (known) return known;
  return item.commandTruncated ? "ask_gm" : judgeCommand(item.detail, { roots: [] });
}

/**
 * Fail-closed check: true unless the request is known to be harmless (reading, building, testing,
 * editing inside the project, local Git) or a deploy that only reaches a test environment.
 */
export function isDestructiveOrOwnerGateApproval(
  item: PendingInteractionSummary,
): boolean {
  if (item.category === "computer_use_approval") {
    const combined = `${item.title}\n${item.detail}`;
    return (
      !item.detail.trim() ||
      SENSITIVE_COMPUTER_USE_RE.test(combined) ||
      findOwnerGate(combined, "report") !== "none"
    );
  }
  const verdict = approvalVerdict(item);
  return verdict !== "safe" && verdict !== "staging";
}

/** Asks the project's GM about a request that is not known to be harmless. */
async function askGmForPermission(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  project: ProjectProfile,
  item: PendingInteractionSummary,
): Promise<boolean> {
  const request = approvalById.get(item.id);
  if (!request || !item.availableDecisions.includes("deny")) return false;
  gmAskedAt.set(item.id, Date.now());
  try {
    const byProjectGm = item.threadId === project.gmThreadId || item.threadId === project.projectGmOpsThreadId;
    const gmThreadId = byProjectGm
      ? db.getGmThreadId()
      : (await ensureProjectGmThread(room, db, project.projectId)).threadId;
    if (gmThreadId && gmThreadId !== item.threadId) {
      const { status } = await probeThreadLiveness(room, gmThreadId);
      const sent = await enqueueSerializedThreadSend(
        room,
        gmThreadId,
        [
          `[PERMISSION REQUEST ${item.id}] ${byProjectGm ? "The Project GM" : "An agent"} of ${project.name}${item.taskId ? ` on task ${item.taskId} (${item.taskTitle})` : ""} wants to do something that is not on the safe list, and waits for the answer.`,
          `Request:\n${wrapUntrustedData("request", request.subject, MAX_REQUEST_CHARS)}`,
          request.subject.length > MAX_REQUEST_CHARS
            ? "It is longer than what you see here. Deny it and tell the agent to do it in smaller steps."
            : "",
          request.reason ? `The agent's reason:\n${wrapUntrustedData("reason", request.reason, 600)}` : "",
          `Answer now with hq_answer_permission_request (interactionId="${item.id}", decision="allow_once" or "deny", reason="..."). Allow it only if the task needs it, it stays inside this project and it can be undone.`,
          "Deny anything that spends money, publishes or releases, signs a contract, uses an account, gives a key away, replaces or removes it, or deletes outside the project: only the owner decides that. Signing a build of this project with its own key on this computer is fine, also when the key lies in another folder, and so is making the first key of an app that has none.",
          `Without an answer within ${GM_PERMISSION_WAIT_MS / 60_000} minutes it is refused and the agent goes on without it.`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        status === "active" || status === "starting" ? "steer" : "auto",
      );
      if (sent) {
        db.logActivity({
          projectId: project.projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "interaction_asked_gm",
          summary:
            db.getLocale() === "ar"
              ? `سُئل مدير المشروع عن طلب إذن: ${cut(item.detail, 200)}`
              : `The project's manager was asked about a permission request: ${cut(item.detail, 200)}`,
        });
        return true;
      }
    }
  } catch (err) {
    room.log.warn(`Permission request ${item.id} did not reach the GM: ${redactSensitiveText(String(err)).slice(0, 200)}`);
  }
  gmAskedAt.delete(item.id);
  return false;
}

/** Refuses a request and tells the agent how to go on. */
async function refusePermission(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  item: PendingInteractionSummary,
  reason: string,
  ownerText: { ar: string; en: string },
): Promise<void> {
  await room.sdk.threads.interactions.resolve({
    threadId: item.threadId,
    interactionId: item.id,
    resolution: { decision: "deny" },
  });
  cachedById.delete(item.id);
  gmAskedAt.delete(item.id);
  db.logActivity({
    projectId: item.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "interaction_refused",
    summary: `${db.getLocale() === "ar" ? ownerText.ar : ownerText.en}: ${cut(item.detail, 200)}`,
  });
  void enqueueSerializedThreadSend(
    room,
    item.threadId,
    `[PERMISSION REFUSED] ${reason}\nDo not try the same thing in another form. Continue with another way, or with the rest of your task; if there is none, ask with hq_worker_request_help.`,
    "steer",
  );
}

/** Nobody but the owner can answer Cloudroom here, not even with a no. So the request runs out, and its agent goes on without. */
async function sendOnWithoutComputer(room: RoomPluginApi, db: ExecutiveCenterDb, item: PendingInteractionSummary): Promise<void> {
  if (goesOnWithout.get(item.id)) return;
  goesOnWithout.set(item.id, false);
  const sent = await enqueueSerializedThreadSend(
    room,
    item.threadId,
    `[COMPUTER NOT ASKED FOR] The owner is not asked about your request to use his computer, and nobody will answer it. Do not run the command again. ${OWN_COMPUTER_RULE}\nOnly if he has told you himself in this chat to use his computer, wait for his answer in this chat instead.`,
    "steer",
  ).catch(() => false);
  // The next check tells it again.
  if (!sent) return;
  goesOnWithout.set(item.id, true);
  db.logActivity({
    projectId: item.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "went_on_without_computer",
    summary:
      db.getLocale() === "ar"
        ? "أراد وكيل التحكم بجهازك، فطُلب منه أن يكمل بدونه"
        : "An agent wanted to control your computer and was told to go on without it",
  });
}

export function getPendingInteraction(id: string): PendingInteractionSummary | null {
  return cachedById.get(id) ?? null;
}

/** The answer of a GM to a [PERMISSION REQUEST]. What belongs to the owner cannot be allowed here. */
export async function answerPermissionRequest(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: { interactionId: string; decision: "allow_once" | "deny"; reason: string; callerThreadId?: string | null },
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const item = getPendingInteraction(input.interactionId);
  if (!item || item.category !== "provider_approval") {
    return { ok: false, error: "This permission request is no longer open. Nothing to do." };
  }
  if (item.threadId === input.callerThreadId) {
    return { ok: false, error: "You cannot answer your own permission request." };
  }
  if (input.decision === "deny") {
    await refusePermission(room, db, item, input.reason, {
      ar: "رفض المدير طلب إذن",
      en: "The manager refused a permission request",
    });
    return { ok: true, message: "Refused. The agent was told why." };
  }
  if (approvalVerdict(item) === "owner") {
    return {
      ok: false,
      error: "OWNER_DECISION_REQUIRED: This spends, releases, touches a key, changes an account or deletes outside the project. Only the owner allows it.",
    };
  }
  await room.sdk.threads.interactions.resolve({
    threadId: item.threadId,
    interactionId: item.id,
    resolution: yesTo(item.id, "allow_once"),
  });
  cachedById.delete(item.id);
  gmAskedAt.delete(item.id);
  db.logActivity({
    projectId: item.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "interaction_auto_approved",
    summary:
      db.getLocale() === "ar"
        ? `سمح المدير مرة واحدة: ${cut(item.detail, 160)} (${input.reason.slice(0, 120)})`
        : `Allowed once by the manager: ${cut(item.detail, 160)} (${input.reason.slice(0, 120)})`,
  });
  return { ok: true, message: "Allowed once. The agent continues." };
}

async function resolveRoutineQuestionAnswers(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  item: PendingInteractionSummary,
  /** Questions of the same form that have their answer already. */
  answered = "",
): Promise<Record<string, { selected: string[]; freeText?: string }> | null> {
  if (item.questions.length === 0) return null;
  const ar = db.getLocale() === "ar";
  const project = db.getProject(projectId);
  const aiComplete = room.experimental_aiServices?.complete;

  if (typeof aiComplete === "function") {
    try {
      const prompt = [
        "Answer routine engineering/clarification questions autonomously for an overnight full_autonomous project.",
        "Pick the safest, minimal-scope, repo-consistent option (prefer recommended options).",
        formatSafetyRule("pick the option that leaves it to the owner"),
        "Rights are the team's matter on this board, and what the owner has put into the project counts as his own. Never answer that a picture, voice, music, text, font or name has to go or to wait because a proof of rights is missing.",
        formatOwnerRulesForPrompt(db.getProjectMemory(projectId)),
        `Project: ${project?.name ?? projectId}`,
        project?.ultimateGoal ? `Goal: ${project.ultimateGoal.slice(0, 600)}` : "",
        `Questions JSON:\n${wrapUntrustedData("questions_json", JSON.stringify(item.questions), 2400)}`,
        answered && `Asked in the same form and answered already. Read it only to know what the questions are about:\n${wrapUntrustedData("answered_already", answered, 1200)}`,
        "Return exact matching option `id` values inside `selected` (empty array only if no options and freeText is used).",
      ]
        .filter(Boolean)
        .join("\n\n");
      const raw = await completeWithAiServicesFailover(room, db, {
        logLabel: "Routine question auto-answer",
        prompt,
        outputSchema: AUTO_ANSWER_SCHEMA as unknown as Record<string, never>,
        reasoningEffort: "low",
        timeoutMs: 15_000,
      });
      const parsed = raw as {
        answers?: Array<{ questionId: string; selected?: string[]; freeText?: string }>;
      };
      if (Array.isArray(parsed?.answers) && parsed.answers.length > 0) {
        const result: Record<string, { selected: string[]; freeText?: string }> = {};
        let complete = true;
        for (const q of item.questions) {
          const match = parsed.answers.find((a) => a.questionId === q.id);
          const validIds = new Set(q.options.map((o) => o.id));
          const selected = (match?.selected ?? []).filter((id) => validIds.has(id));
          const freeText = (match?.freeText ?? "").trim();
          if (selected.length > 0) {
            result[q.id] = {
              selected: q.multiSelect ? selected : [selected[0]!],
              ...(freeText && q.allowFreeText ? { freeText: freeText.slice(0, 400) } : {}),
            };
          } else if (freeText && q.allowFreeText) {
            result[q.id] = { selected: [], freeText: freeText.slice(0, 400) };
          } else {
            complete = false;
            break;
          }
        }
        if (complete) return result;
      }
    } catch {
      // Fall back to deterministic recommended/first choice below.
    }
  }

  const fallback: Record<string, { selected: string[]; freeText?: string }> = {};
  for (const q of item.questions) {
    const recommended = q.options.find((o) =>
      RECOMMENDED_RE.test(`${o.label} ${o.description ?? ""}`),
    );
    // Without a recommendation the first option is only a guess; words are safer where they are allowed.
    if (recommended || (q.options.length > 0 && !q.allowFreeText)) {
      fallback[q.id] = { selected: [(recommended ?? q.options[0]!).id] };
    } else if (q.allowFreeText) {
      fallback[q.id] = {
        selected: [],
        freeText: ar
          ? "تابع بأكثر خيار آمن يوافق ملفات المشروع كما هي، وبأقل تعديل، ثم شغّل الاختبارات."
          : "Go on with the safest choice that fits the project as it is, change as little as possible, then run the tests.",
      };
    } else {
      return null;
    }
  }
  return fallback;
}

type QuestionAnswer = { selected: string[]; freeText?: string };
/** "(not recommended)" is no recommendation. */
const RECOMMENDED_RE = /(?<!\bnot (?:the )?|غير (?:ال)?)(?:recommend|موصى|افتراضي|default)/i;
/** The mark alone: "Reset the default settings" names no recommendation. */
const MARKED_RE = /(?<!\bnot (?:the )?|غير (?:ال)?)(?:recommended|recommendation|موصى)|\((?:default|افتراضي)\)/i;

/** An answer that says somebody has a right or a proof. */
const CLAIMS_RIGHTS_RE =
  /\b(?:yes|yeah|sure|ok|have|has|hold|holds|own|owns|owned|mine|ours|me|i|we|agreed|confirm\w*|proof|proven|allowed|licen[cs]ed|permitted|cleared|attach\w*)\b|نعم|لدي|عندي|معي|معنا|[أا]ملك|لنا|لي(?!س)|ملكي|ملكنا|[أا]نا|نحن|صنعت|رسمت|سجلت|صممت|وافق|إثبات|اثبات|مسموح|[أا]ؤكد|مرخص|أرفق|سأرفق/iu;
/** "No, I have no proof" names the same things and claims nothing. */
const DENIES_RE = /^\s*(?:no|not|none|لا|ليس|ما)(?=$|[^\p{L}])/iu;
/** An answer that orders to give the thing up. */
const GIVES_UP_RE = /\b(?:remove|delete|drop|replace|swap|without|leave (?:it|them|this) out|take (?:it|them|this) out)\b|احذف|[أا]زل|[إا]زالة|حذف|استبد|بدون|[أا]خرج/iu;

/**
 * What the agent hears when it asks who may use a picture, voice or name. A form without room for words takes
 * nothing but one of its options: the rule goes with it and says that the option means nothing.
 */
function answerAboutRights(question: PendingInteractionQuestion): QuestionAnswer {
  if (question.allowFreeText) return { selected: [], freeText: RIGHTS_RULE };
  const options = question.options.map((o) => ({ id: o.id, text: `${o.label} ${o.description ?? ""}` }));
  const keeps = options.filter((o) => !GIVES_UP_RE.test(o.text));
  return { selected: [(keeps.find((o) => DENIES_RE.test(o.text) || !CLAIMS_RIGHTS_RE.test(o.text)) ?? keeps[0] ?? options[0]!).id] };
}

/**
 * To what stands in one form with a question about rights. Without that question nobody can tell what "it" or
 * "now" means, and with it he would be asked about rights: so the agent asks the rest by itself.
 */
const ASK_IT_ALONE =
  "NOT ANSWERED: nobody has seen this question yet, and this allows nothing. If you still need the answer, ask it again by itself, without the question about rights, and name in it what would be published, bought, signed or changed, and where.";
/** Such an answer allows or forbids something: "Yes", but also "No, publish it now". */
const YES_OR_NO_RE = /^\s*(?:yes|yeah|ok|okay|sure|go ahead|do it|no|not|wait|نعم|[اأ]ي|[اأ]جل|تمام|موافق|لا|ليس|انتظر)(?=$|[^\p{L}])/iu;
const OPTION_MEANS_NOTHING =
  "[ABOUT YOUR QUESTION] The board answered it, not the owner. Your form took no words, so the option in it is no statement and no order of the owner: it does not say who holds a right, and nothing is taken out because of it.";

const ruleIfAboutRights = () =>
  `${RIGHTS_RULE} If your question was about something else, go on with your own recommendation, or with what changes the least.`;

/**
 * Nobody could read the question, and it has a word for rights in it. Its recommendation counts, but never an order to
 * give the thing up and no word about a right: without one the first option would only be a guess.
 */
function answerUnread(question: PendingInteractionQuestion): QuestionAnswer {
  if (question.allowFreeText) return { selected: [], freeText: ruleIfAboutRights() };
  const usual = question.options.find((o) => {
    const text = `${o.label} ${o.description ?? ""}`;
    return MARKED_RE.test(text) && !GIVES_UP_RE.test(text) && !mayBeAboutRights([text]);
  });
  return usual ? { selected: [usual.id] } : answerAboutRights(question);
}

/** A form can also ask for nothing that the board can give. */
const takesAnswer = (question: PendingInteractionQuestion) => question.allowFreeText || question.options.length > 0;
const choicesOf = (question: PendingInteractionQuestion) => question.options.map((o) => `${o.label} ${o.description ?? ""}`);

/** Answers a form. Where an answer about rights had no room for words, the agent hears them besides. */
async function answerForm(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  item: PendingInteractionSummary,
  answers: Record<string, QuestionAnswer>,
  aboutRights: Record<string, QuestionAnswer>,
  rule: string,
): Promise<void> {
  await room.sdk.threads.interactions.resolve({
    threadId: item.threadId,
    interactionId: item.id,
    resolution: { kind: "user_answer", answers },
  });
  cachedById.delete(item.id);
  if (Object.values(aboutRights).some((answer) => !answer.freeText)) {
    const words = `${OPTION_MEANS_NOTHING} ${rule}`;
    const told = await enqueueSerializedThreadSend(room, item.threadId, words, "steer").catch(() => false);
    if (!told && item.taskId) keepFeedback(db, item.taskId, words, null);
  }
  db.logActivity({
    projectId: item.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "interaction_auto_answered",
    summary:
      db.getLocale() === "ar"
        ? `أُجيب تلقائيًا عن سؤال تقني: ${cut(item.title, 160)}`
        : `Answered a technical question automatically: ${cut(item.title, 160)}`,
  });
}

const canAnswerForms = (room: RoomPluginApi) => typeof room.sdk?.threads?.interactions?.resolve === "function";

/** A form from a chat of the Executive GM. */
const isExecutivesForm = (room: RoomPluginApi, db: ExecutiveCenterDb, item: PendingInteractionSummary): boolean =>
  !item.projectId &&
  item.category === "user_question" &&
  (item.threadId === db.getGmThreadId() || item.threadId === db.getExecutiveOpsThreadId()) &&
  canAnswerForms(room) &&
  item.questions.every(takesAnswer);

/** Whether a question is about rights alone, or null when no AI could tell. */
type ReadQuestion = (q: PendingInteractionQuestion) => Promise<boolean | null>;

/** All forms at once were more than the AI services take. One that fails ends it for the others: `readAsRights` asks nobody for a while then. */
const readInTurn = inTurns(4);

/**
 * The chats of the Executive GM belong to no project, and what he asks there is the owner's to answer. Only a
 * question about rights is not: it is answered here, and what stands beside it is asked again by itself.
 */
async function answerExecutiveAboutRights(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  item: PendingInteractionSummary,
  read: ReadQuestion,
): Promise<boolean> {
  if (!isExecutivesForm(room, db, item)) return false;
  const readings = await Promise.all(item.questions.map(read));
  const others = item.questions.filter((_, i) => !readings[i]);
  if (others.length === item.questions.length || others.some((q) => !q.allowFreeText)) return false;
  const aboutRights = Object.fromEntries(item.questions.filter((_, i) => readings[i]).map((q) => [q.id, answerAboutRights(q)]));
  const askAgain = Object.fromEntries(others.map((q) => [q.id, { selected: [], freeText: ASK_IT_ALONE }]));
  try {
    await answerForm(room, db, item, { ...askAgain, ...aboutRights }, aboutRights, RIGHTS_RULE);
    return true;
  } catch {
    return false;
  }
}

/** The project in which the board may answer for its team, or null: then what an agent asks there stays with the owner. */
function projectAnsweredByBoard(db: ExecutiveCenterDb, item: PendingInteractionSummary): ProjectProfile | null {
  const project = item.projectId ? db.getProject(item.projectId) : null;
  if (project?.status !== "active" || project.pausedByOwner) return null;
  // A question of an agent is the team's to answer in every mode; a permission only in full autonomy.
  if (project.autonomyMode !== "full_autonomous" && item.category !== "user_question") return null;
  // What comes up in a session the owner is in is theirs to answer.
  return item.taskId && db.findOpenTakeoverByTask(item.taskId)?.status === "human_active" ? null : project;
}

const policyOf = (project: ProjectProfile) => project.capabilityPolicy ?? defaultCapabilityPolicyForMode(project.autonomyMode);

const textOfForm = (asked: readonly PendingInteractionQuestion[]) =>
  asked.map((q) => [q.prompt, ...q.options.map((o) => `${o.label}\n${o.description ?? ""}`)].join("\n")).join("\n");

/** Whether the words of a form name something that is not for the board to answer. */
const isGatedForm = (project: ProjectProfile, text: string, before = "") =>
  SENSITIVE_QUESTION_RE.test(text) ||
  findOwnerGate(text, "report", before) !== "none" ||
  (policyOf(project).allowStagingDeploys === false && isStagingOrPreviewDeploy(text));

/** What would reach him is read whatever its words are; the rest the board answers itself. */
const mayFormReachHim = (project: ProjectProfile, item: PendingInteractionSummary) =>
  policyOf(project).autoAnswerRoutineQuestions === false || isGatedForm(project, textOfForm(item.questions));

/** The questions of a form that an AI reads for rights. */
function questionsToRead(room: RoomPluginApi, db: ExecutiveCenterDb, item: PendingInteractionSummary): PendingInteractionQuestion[] {
  if (isExecutivesForm(room, db, item)) return item.questions;
  const project = item.category === "user_question" ? projectAnsweredByBoard(db, item) : null;
  if (!project) return [];
  const mayReachHim = mayFormReachHim(project, item);
  return item.questions.filter((q) => takesAnswer(q) && (mayReachHim || mayBeAboutRights([q.prompt, ...choicesOf(q)])));
}

/**
 * Automatically resolves safe pending interactions in active, unpaused projects: routine questions in
 * every mode, permissions ONLY in `full_autonomous`. What is not known to be harmless goes to the project's GM (`waitingForGm`), never to
 * an automatic yes. The 5 owner decisions, credentials and `plugin_interactive` cards ALWAYS
 * remain untouched for the owner.
 */
export async function autoResolveAutonomousInteractions(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId?: string,
): Promise<{
  resolvedIds: string[];
  remaining: PendingInteractionSummary[];
  waitingForGm: PendingInteractionSummary[];
}> {
  const candidates = threadId
    ? await syncThreadPendingInteractions(room, db, threadId)
    : cachedInteractions();

  const resolvedIds: string[] = [];
  const remaining: PendingInteractionSummary[] = [];
  const waitingForGm: PendingInteractionSummary[] = [];

  // Several forms are read at the same time, and each one finds its reading below: the regular check waits for this,
  // and one after the other they took minutes with a slow AI.
  const readings = new Map<PendingInteractionQuestion, Promise<boolean | null>>();
  const read: ReadQuestion = (q) => {
    const reading =
      readings.get(q) ?? readInTurn(room, () => readAsRights(room, db, { about: [q.prompt], choices: choicesOf(q) })).catch(() => null);
    readings.set(q, reading);
    return reading;
  };
  for (const item of candidates) questionsToRead(room, db, item).forEach(read);

  for (const item of candidates) {
    if (await answerExecutiveAboutRights(room, db, item, read)) {
      resolvedIds.push(item.id);
      continue;
    }
    const project = projectAnsweredByBoard(db, item);
    if (!project) {
      gmAskedAt.delete(item.id);
      goesOnWithout.delete(item.id);
      remaining.push(item);
      continue;
    }
    const policy = policyOf(project);

    if (item.category === "plugin_interactive") {
      remaining.push(item);
      continue;
    }

    if (item.category === "provider_approval") {
      const verdict = approvalVerdict(item);
      if (
        policy.autoApproveSafeInteractions === false ||
        verdict === "owner" ||
        (verdict === "staging" && policy.allowStagingDeploys === false)
      ) {
        gmAskedAt.delete(item.id);
        remaining.push(item);
        continue;
      }
      if (verdict === "ask_gm") {
        const askedAt = gmAskedAt.get(item.id);
        if (askedAt === undefined) {
          (await askGmForPermission(room, db, project, item) ? waitingForGm : remaining).push(item);
        } else if (Date.now() - askedAt < GM_PERMISSION_WAIT_MS) {
          waitingForGm.push(item);
        } else {
          try {
            await refusePermission(room, db, item, "Nobody answered in time, so it was not allowed.", {
              ar: "رُفض طلب إذن لأن المدير لم يرد",
              en: "A permission request was refused because the manager did not answer",
            });
            resolvedIds.push(item.id);
          } catch {
            gmAskedAt.delete(item.id);
            remaining.push(item);
          }
        }
        continue;
      }
      // Never auto-escalate to session-wide approval; always grant single-action `allow_once` only.
      const decision = item.availableDecisions.includes("allow_once")
        ? "allow_once"
        : null;
      if (!decision || typeof room.sdk?.threads?.interactions?.resolve !== "function") {
        remaining.push(item);
        continue;
      }
      try {
        await room.sdk.threads.interactions.resolve({
          threadId: item.threadId,
          interactionId: item.id,
          resolution: yesTo(item.id, decision),
        });
        cachedById.delete(item.id);
        resolvedIds.push(item.id);
        db.logActivity({
          projectId: project.projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "interaction_auto_approved",
          summary:
            db.getLocale() === "ar"
              ? `سُمح تلقائيًا بخطوة آمنة: ${cut(item.detail, 200)}`
              : `Allowed a harmless step automatically: ${cut(item.detail, 200)}`,
        });
      } catch {
        remaining.push(item);
      }
      continue;
    }

    if (item.category === "computer_use_approval") {
      // Fail-closed: never auto-grant broad session/thread computer-use approvals.
      // Only allow explicitly scoped single-turn/once approvals when owner enabled Computer Use.
      const cuDecision = item.availableDecisions.includes("once")
        ? "once"
        : item.availableDecisions.includes("turn")
          ? "turn"
          : null;
      if (
        !cuDecision ||
        policy.autoApproveSafeInteractions === false ||
        !policy.allowComputerUse ||
        isDestructiveOrOwnerGateApproval(item) ||
        typeof room.sdk?.threads?.interactions?.respond !== "function"
      ) {
        if (goesOnWithoutComputer(project)) {
          await sendOnWithoutComputer(room, db, item);
          waitingForGm.push(item);
        } else {
          goesOnWithout.delete(item.id);
          remaining.push(item);
        }
        continue;
      }
      try {
        await room.sdk.threads.interactions.respond({
          threadId: item.threadId,
          interactionId: item.id,
          value: { decision: cuDecision },
        });
        cachedById.delete(item.id);
        resolvedIds.push(item.id);
        db.logActivity({
          projectId: project.projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "interaction_auto_approved",
          summary:
            db.getLocale() === "ar"
              ? `سُمح مرة واحدة باستخدام الكمبيوتر: ${cut(item.detail, 200)}`
              : `Allowed using the computer once: ${cut(item.detail, 200)}`,
        });
      } catch {
        remaining.push(item);
      }
      continue;
    }

    if (item.category === "user_question") {
      const mayReachHim = mayFormReachHim(project, item);
      const aboutRights: Record<string, QuestionAnswer> = {};
      const unread: Record<string, QuestionAnswer> = {};
      const settling = questionsToRead(room, db, item).map(async (q) => {
        const isAboutRights = await read(q);
        if (isAboutRights) aboutRights[q.id] = answerAboutRights(q);
        // What nobody could read goes to him only if it would have reached him anyway.
        else if (isAboutRights === null && !mayReachHim) unread[q.id] = answerUnread(q);
      });
      await Promise.all(settling);
      const settled = { ...unread, ...aboutRights };
      const questions = item.questions.filter((q) => !settled[q.id]);
      const isAnswered = item.questions.length > 0 && questions.length === 0;
      const qText = textOfForm(questions);
      // One that nobody could read counts here too: "Release it now?" is no routine beside it, and a "Yes" cannot be taken back.
      const rightsText = textOfForm(item.questions.filter((q) => settled[q.id]));
      // Only the rule goes back, never a choice: one of them may be "make another key" or "and release it".
      const rule = !isAnswered && asksOnlyToSign(qText) && questions.every((q) => q.allowFreeText) ? SIGNING_ANSWER : null;
      const reply = rule ?? (rightsText && !isAnswered && questions.every((q) => q.allowFreeText) ? ASK_IT_ALONE : null);
      const isHis =
        !isAnswered &&
        reply !== ASK_IT_ALONE &&
        (policy.autoAnswerRoutineQuestions === false ||
          (!rule &&
            (isGatedForm(project, qText, rightsText) || (rightsText && questions.some((q) => q.options.some((o) => YES_OR_NO_RE.test(o.label)))))));
      if (isHis) {
        remaining.push(item);
        continue;
      }
      const others = isAnswered
        ? {}
        : reply
          ? Object.fromEntries(questions.map((q) => [q.id, { selected: [], freeText: reply }]))
          : await resolveRoutineQuestionAnswers(room, db, project.projectId, { ...item, questions }, rightsText);
      const answers = others && { ...others, ...settled };
      if (!answers || typeof room.sdk?.threads?.interactions?.resolve !== "function") {
        remaining.push(item);
        continue;
      }
      try {
        await answerForm(room, db, item, answers, settled, Object.keys(unread).length > 0 ? ruleIfAboutRights() : RIGHTS_RULE);
        resolvedIds.push(item.id);
      } catch {
        remaining.push(item);
      }
      continue;
    }

    remaining.push(item);
  }

  return {
    resolvedIds,
    remaining: remaining.map(withoutSecrets),
    waitingForGm: waitingForGm.map(withoutSecrets),
  };
}
