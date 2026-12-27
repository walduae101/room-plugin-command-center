import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  classifyOwnerBusinessGate,
  isStagingOrPreviewDeploy,
} from "../shared/governance-policy";
import {
  defaultCapabilityPolicyForMode,
  type PendingInteractionCategory,
  type PendingInteractionQuestion,
  type PendingInteractionSummary,
} from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import { wrapUntrustedData } from "./prompt-guard";
import type { CommandCenterDb } from "./db";

const cachedById = new BoundedMap<string, PendingInteractionSummary>(500);

export function clearInteractionBridgeState(): void {
  cachedById.clear();
}

export function listCachedPendingInteractions(
  projectId?: string | null,
): PendingInteractionSummary[] {
  const rows = [...cachedById.values()];
  const filtered = projectId ? rows.filter((r) => r.projectId === projectId) : rows;
  return filtered.sort((a, b) => a.createdAt - b.createdAt);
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
    const cmd = rawCmd.slice(0, 280);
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
      detail: detail.slice(0, 280),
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
      detail: rawPlan.slice(0, 320),
      truncated: rawPlan.length > 320,
    };
  }
  return { title: "Approval required", detail: kind.slice(0, 200), truncated: kind.length > 200 };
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
          ? payload.title.slice(0, 200)
          : "Allow this thread to use Computer Use?",
      detail: detailParts.join(" · ").slice(0, 600),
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
    const combinedDetail = [summ.detail, reason].filter(Boolean).join(" — ");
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
      detail: combinedDetail.slice(0, 600),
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
                label: String(oObj.label ?? oObj.value ?? "").slice(0, 200),
                ...(typeof oObj.description === "string"
                  ? { description: oObj.description.slice(0, 200) }
                  : {}),
              };
            })
          : [];
        return {
          id: String(qObj.id ?? "").slice(0, 160),
          prompt: String(qObj.prompt ?? "").slice(0, 500),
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
      title: questions[0]?.prompt.slice(0, 160) || "Agent question",
      detail:
        questions.length > 1 ? `${questions.length} questions awaiting answer` : "",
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
          ? payload.title.slice(0, 200)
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

export async function syncThreadPendingInteractions(
  room: RoomPluginApi,
  db: CommandCenterDb,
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
    const mapped = arr
      .map((row) =>
        classifyPendingInteraction(row, {
          threadId,
          taskId: task?.id ?? null,
          projectId,
          taskTitle: task?.title ?? null,
        }),
      )
      .filter((x): x is PendingInteractionSummary => x !== null);
    replaceThreadCache(threadId, mapped);
    return mapped;
  } catch {
    return [];
  }
}

export async function syncAllActivePendingInteractions(
  room: RoomPluginApi,
  db: CommandCenterDb,
): Promise<PendingInteractionSummary[]> {
  if (typeof room.sdk?.threads?.interactions?.list !== "function") {
    return listCachedPendingInteractions();
  }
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
  for (const tid of threadIds) {
    await syncThreadPendingInteractions(room, db, tid);
  }
  return listCachedPendingInteractions();
}

export async function respondToPendingInteraction(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    threadId: string;
    interactionId: string;
    category: PendingInteractionCategory;
    decision?: string;
    answers?: Record<string, { selected: string[]; freeText?: string }>;
  },
): Promise<{ ok: boolean }> {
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
      resolution:
        input.decision === "deny"
          ? { decision: "deny" }
          : { decision: input.decision, grantedPermissions: null },
    });
  } else if (input.category === "user_question") {
    if (!input.answers || Object.keys(input.answers).length === 0) {
      throw new Error("At least one answer is required for user_question.");
    }
    await room.sdk.threads.interactions.resolve({
      threadId: input.threadId,
      interactionId: input.interactionId,
      resolution: {
        kind: "user_answer",
        answers: input.answers,
      },
    });
  } else {
    throw new Error(
      "Interactive plugin cards must be completed directly in the thread pane.",
    );
  }

  cachedById.delete(input.interactionId);
  db.logActivity({
    projectId: existing?.projectId ?? null,
    taskId: existing?.taskId ?? null,
    actorSeatId: null,
    kind: "interaction_resolved",
    summary: `Owner resolved ${input.category} (${input.decision ?? "answered"}).`,
  });
  return { ok: true };
}

/* ── Autonomous Overnight Interaction Auto-Resolver ─────────────────────── */

const DESTRUCTIVE_COMMAND_RE =
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r\b[^\n]*-[a-z]*f\b|-[a-z]*f\b[^\n]*-[a-z]*r\b)|\brmdir\s+\/s|\bdel\s+\/[fqs]|\brd\s+\/s|\bformat\s+[a-z]:|\bmkfs\.|\bdd\s+if=|\bshutdown\b|\breboot\b|\bdiskpart\b|\bbcdedit\b|\breg\s+delete\b|\bgit\s+push\s+(?:--force(?:-with-lease)?|-f|[^\n]*\+[a-z0-9_/-]+)\b|\bgit\s+(?:clean\s+-[a-z]*f|reset\s+--hard)\b|\b(?:bash|sh|zsh|dash)\s+-c\b|\bcmd(?:\.exe)?\s+\/[ck]\b|\b(?:pwsh|powershell)(?:\.exe)?\b[^\n]*(?:-enc|-encodedcommand|-c\b|-command\b)|\bperl\s+-e\b|\bruby\s+-e\b|\bnode\s+(?:-e|--eval)\b|\bpython3?\s+-c\b|\bnpx\s+|\b(?:chmod|chown|icacls|takeown|schtasks|crontab)\b|\$\(|`|\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|pwsh|powershell)\b|\biex\b|\binvoke-expression\b|\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b|\bdelete\s+from\s+[a-z0-9_."`[\]]+\s*(?:;|$)|\bremove-item\b[^\n]*(?:-recurse[^\n]*-force|-force[^\n]*-recurse)/i;
const SENSITIVE_FILE_CHANGE_RE =
  /(?:^|[\s"'=<>\\/])(?:\.ssh|\.aws|\.gnupg|\.kube[\\/]config|\.env(?:\..+)?|authorized_keys|id_rsa|id_ed25519|\.bashrc|\.zshrc|\.profile|\.npmrc|\.pypirc|\.netrc|\.git[\\/](?:config|hooks(?:[\\/][^\s"'<>]+)?)|\.vscode[\\/]tasks\.json|mcp_config\.json)(?:[\\/\s"'<>]|$)/i;

const SENSITIVE_COMPUTER_USE_RE =
  /\b(password|passcode|keychain|credential\s*manager|wallet|bank|billing|payment|uac|administrator|regedit|cmdkey|bitlocker|apple\s*id|2fa|otp|captcha|recaptcha|turnstile)\b|كلمة\s+(?:المرور|السر)|رمز\s+(?:تحقق|التحقق)|بطاقة\s+ائتمان|فوترة|دفع\s+مالي/i;

const SENSITIVE_QUESTION_RE =
  /\b(2fa|otp|captcha|recaptcha|turnstile|password|passcode|pin\s+code|secret\s+key|api\s*key|credit\s*card|cvv|billing|invoice|payment|paid\s+plan|sign[- ]?off|ssh\s*key|signing\s*key|keystore|certificate|legal|copyright|license\s+agreement|terms\s+of\s+service|production\s+release|store\s+submission|app\s*store|google\s*play)\b|رمز\s+(?:تحقق|التحقق|مرور|سري)|كلمة\s+(?:المرور|السر)|مفتاح\s+(?:توقيع|سري|api)|شهادة\s+توقيع|بطاقة\s+ائتمان|فوترة|دفع\s+مالي|نشر\s+(?:حي|إنتاجي|عام)|إطلاق\s+للجمهور|قرار\s+قانوني|اعتماد\s+نهائي|كابتشا/i;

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

/**
 * Fail-closed check: returns true if an approval prompt is truncated, destructive,
 * targets sensitive OS/credential UI, or hits an exclusive owner business gate.
 */
export function isDestructiveOrOwnerGateApproval(
  item: PendingInteractionSummary,
): boolean {
  if (item.commandTruncated) return true;
  const combined = `${item.title}\n${item.detail}`.trim();
  if (!item.detail.trim()) return true;
  if (DESTRUCTIVE_COMMAND_RE.test(combined)) return true;
  if (SENSITIVE_FILE_CHANGE_RE.test(combined)) return true;
  if (
    item.category === "computer_use_approval" &&
    SENSITIVE_COMPUTER_USE_RE.test(combined)
  ) {
    return true;
  }
  const gate = classifyOwnerBusinessGate({
    title: item.title,
    targetOutcome: item.detail,
  });
  if (gate.requiresOwner) return true;
  return false;
}

async function resolveRoutineQuestionAnswers(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  item: PendingInteractionSummary,
): Promise<Record<string, { selected: string[]; freeText?: string }> | null> {
  if (item.questions.length === 0) return null;
  const ar = db.getLocale() === "ar";
  const project = db.getProject(projectId);
  const memory = db.getProjectMemory(projectId);
  const aiComplete = room.experimental_aiServices?.complete;

  if (typeof aiComplete === "function") {
    try {
      const prompt = [
        "Answer routine engineering/clarification questions autonomously for an overnight full_autonomous project.",
        "Pick the safest, minimal-scope, repo-consistent option (prefer recommended options).",
        `Project: ${project?.name ?? projectId}`,
        project?.ultimateGoal ? `Goal: ${project.ultimateGoal.slice(0, 600)}` : "",
        memory?.pinnedOwnerRules
          ? `Pinned owner rules:\n${memory.pinnedOwnerRules.slice(0, 800)}`
          : "",
        memory && memory.userPreferences.length > 0
          ? `User preferences:\n${memory.userPreferences.slice(0, 6).join("\n")}`
          : "",
        memory && memory.doNotBreak.length > 0
          ? `Do not break:\n${memory.doNotBreak.slice(0, 6).join("\n")}`
          : "",
        `Questions JSON:\n${wrapUntrustedData("questions_json", JSON.stringify(item.questions), 2400)}`,
        "Return exact matching option `id` values inside `selected` (empty array only if no options and freeText is used).",
      ]
        .filter(Boolean)
        .join("\n\n");
      const raw = await aiComplete({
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
    if (q.options.length > 0) {
      const rec =
        q.options.find((o) =>
          /recommend|موصى|افتراضي|default/i.test(`${o.label} ${o.description ?? ""}`),
        ) ?? q.options[0]!;
      fallback[q.id] = { selected: [rec.id] };
    } else if (q.allowFreeText) {
      fallback[q.id] = {
        selected: [],
        freeText: ar
          ? "تابع بأأمن افتراضي متوافق مع المستودع الحالي ونطاق التعديل الأدنى، ثم تحقّق بالاختبارات."
          : "Proceed with the safest repo-consistent default, minimal scope, and verify with tests.",
      };
    } else {
      return null;
    }
  }
  return fallback;
}

/**
 * Automatically resolves safe pending interactions ONLY in active, unpaused
 * `full_autonomous` projects. Destructive commands, truncated commands,
 * credential/2FA/CAPTCHA/billing/owner-gate prompts, and `plugin_interactive`
 * cards ALWAYS remain untouched for the human owner.
 */
export async function autoResolveAutonomousInteractions(
  room: RoomPluginApi,
  db: CommandCenterDb,
  threadId?: string,
): Promise<{ resolvedIds: string[]; remaining: PendingInteractionSummary[] }> {
  const candidates = threadId
    ? await syncThreadPendingInteractions(room, db, threadId)
    : listCachedPendingInteractions();

  const resolvedIds: string[] = [];
  const remaining: PendingInteractionSummary[] = [];

  for (const item of candidates) {
    const project = item.projectId ? db.getProject(item.projectId) : null;
    if (
      !project ||
      project.status !== "active" ||
      project.pausedByOwner ||
      project.autonomyMode !== "full_autonomous"
    ) {
      remaining.push(item);
      continue;
    }
    const policy =
      project.capabilityPolicy ?? defaultCapabilityPolicyForMode(project.autonomyMode);

    if (item.category === "plugin_interactive") {
      remaining.push(item);
      continue;
    }

    if (item.category === "provider_approval") {
      if (
        policy.autoApproveSafeInteractions === false ||
        isDestructiveOrOwnerGateApproval(item)
      ) {
        remaining.push(item);
        continue;
      }
      if (
        policy.allowStagingDeploys === false &&
        isStagingOrPreviewDeploy(`${item.title}\n${item.detail}`)
      ) {
        remaining.push(item);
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
          resolution: { decision, grantedPermissions: null },
        });
        cachedById.delete(item.id);
        resolvedIds.push(item.id);
        db.logActivity({
          projectId: project.projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "interaction_auto_approved",
          summary: `Overnight auto-approved (${decision}): ${item.title.slice(0, 140)}`,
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
        remaining.push(item);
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
          summary: `Overnight auto-approved Computer Use (${cuDecision}): ${item.title.slice(0, 120)}`,
        });
      } catch {
        remaining.push(item);
      }
      continue;
    }

    if (item.category === "user_question") {
      if (policy.autoAnswerRoutineQuestions === false) {
        remaining.push(item);
        continue;
      }
      const qText = item.questions
        .map((q) =>
          [
            q.prompt,
            ...q.options.map((o) => `${o.label} ${o.description ?? ""}`),
          ].join(" "),
        )
        .join("\n");
      if (
        SENSITIVE_QUESTION_RE.test(qText) ||
        classifyOwnerBusinessGate({ title: qText }).requiresOwner ||
        (policy.allowStagingDeploys === false && isStagingOrPreviewDeploy(qText))
      ) {
        remaining.push(item);
        continue;
      }
      const answers = await resolveRoutineQuestionAnswers(
        room,
        db,
        project.projectId,
        item,
      );
      if (!answers || typeof room.sdk?.threads?.interactions?.resolve !== "function") {
        remaining.push(item);
        continue;
      }
      try {
        await room.sdk.threads.interactions.resolve({
          threadId: item.threadId,
          interactionId: item.id,
          resolution: { kind: "user_answer", answers },
        });
        cachedById.delete(item.id);
        resolvedIds.push(item.id);
        db.logActivity({
          projectId: project.projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "interaction_auto_answered",
          summary: `Overnight auto-answered routine question: ${item.title.slice(0, 130)}`,
        });
      } catch {
        remaining.push(item);
      }
      continue;
    }

    remaining.push(item);
  }

  return { resolvedIds, remaining };
}
