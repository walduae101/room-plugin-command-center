import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { cutAtWord } from "../shared/cut-text";
import {
  formatOwnerRulesForPrompt,
  type ProjectMemory,
  type ProjectMemorySourceThread,
} from "../shared/model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { completeWithAiServicesFailover } from "./critic";
import { isPathWithinPolicy, isSensitiveLocalFile } from "./evidence-media";
import { publishSnapshot } from "./orchestrator";
import { asHeMeant } from "./owner-answers";
import { redactSensitiveText } from "./redaction";
import { isTeamChat } from "./workspaces";

export { redactSensitiveText };
export { createProjectSafetyCheckpoint, type SafetyCheckpointResult } from "./safety-copies";

const PROJECT_MEMORY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    achievedWork: { type: "array", items: { type: "string" } },
    architectureNotes: { type: "array", items: { type: "string" } },
    userPreferences: { type: "array", items: { type: "string" } },
    doNotBreak: { type: "array", items: { type: "string" } },
  },
  required: ["achievedWork", "architectureNotes", "userPreferences", "doNotBreak"],
} as const;

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 10_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...args],
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? "").trim(),
          stderr: String(stderr ?? "").trim(),
        });
      },
    );
  });
}

type ListedThreadLike = {
  id: string;
  originPluginId?: string | null;
  title?: string | null;
  visibility?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  updatedAt?: number | null;
  createdAt?: number | null;
};

async function collectPriorProjectThreads(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<ListedThreadLike[]> {
  if (typeof room.sdk?.threads?.list !== "function") return [];
  const project = db.getProject(projectId);
  const skipIds = new Set<string>();
  if (project?.gmThreadId) skipIds.add(project.gmThreadId);
  if (project?.projectGmOpsThreadId) skipIds.add(project.projectGmOpsThreadId);

  const gmThread = db.getGmThreadId();
  if (gmThread) skipIds.add(gmThread);
  const execOpsThread = db.getExecutiveOpsThreadId();
  if (execOpsThread) skipIds.add(execOpsThread);
  for (const st of db.listAgentSeatThreads(projectId)) {
    skipIds.add(st.threadId);
  }
  for (const task of db.getSnapshot().tasks) {
    if (task.projectId === projectId && task.threadVisibility === "hidden" && task.activeThreadId) {
      skipIds.add(task.activeThreadId);
    }
  }

  const byId = new Map<string, ListedThreadLike>();
  for (const archived of [false, true]) {
    try {
      const res = await room.sdk.threads.list({
        projectId,
        archived,
        includeHidden: false,
        // A chat with a parent was opened by an agent for its helper, not by the owner.
        hasParent: false,
        // High, because replaced GM and agent rooms can fill many pages before the owner's chats.
        limit: 500,
      });
      const items = Array.isArray(res)
        ? res
        : (res as { items?: unknown[]; threads?: unknown[] })?.items ??
          (res as { threads?: unknown[] })?.threads ??
          [];
      for (const raw of items) {
        const t = raw as ListedThreadLike;
        if (!t?.id || t.deletedAt != null || skipIds.has(t.id)) continue;
        if (t.visibility === "hidden") continue;
        // Rooms of GMs and agents, old ones too: what they were told is not the owner's own words.
        if (isTeamChat(room, t)) continue;
        byId.set(t.id, t);
      }
    } catch {
      // Optional SDK method in test doubles.
    }
  }

  return [...byId.values()].sort(
    (a, b) => Number(b.updatedAt ?? b.createdAt ?? 0) - Number(a.updatedAt ?? a.createdAt ?? 0),
  );
}

async function readThreadSummaryLines(
  room: RoomPluginApi,
  threadId: string,
): Promise<{ lines: string[]; messageCount: number; snippet: string }> {
  const lines: string[] = [];
  let messageCount = 0;

  if (typeof room.sdk?.threads?.conversationOutline === "function") {
    try {
      const outline = await room.sdk.threads.conversationOutline({ threadId });
      const items = Array.isArray(outline?.items) ? outline.items : [];
      messageCount = items.length;
      for (const item of items.slice(-16)) {
        const role = item.role === "user" ? "User" : "Assistant";
        const preview = redactSensitiveText(String(item.preview ?? "").replace(/\s+/g, " ").trim());
        if (preview) {
          lines.push(`[${role}] ${preview.slice(0, 260)}`);
        }
      }
    } catch {
      // Fall back to output below.
    }
  }

  if (lines.length === 0 && typeof room.sdk?.threads?.output === "function") {
    try {
      const out = await room.sdk.threads.output({ threadId });
      const text = redactSensitiveText(String(out?.output ?? "").replace(/\s+/g, " ").trim());
      if (text) {
        messageCount = Math.max(1, messageCount);
        lines.push(`[Assistant] ${text.slice(0, 420)}`);
      }
    } catch {
      // Ignore unavailable thread output.
    }
  }

  return {
    lines,
    messageCount,
    snippet: lines.at(-1)?.slice(0, 200) ?? "",
  };
}

function readSafeProjectDocExcerpt(sourcePath: string, filename: string, maxChars = 1500): string {
  const fullPath = path.join(sourcePath, filename);
  if (isSensitiveLocalFile(fullPath)) return "";
  try {
    const realRoot = fs.realpathSync(sourcePath);
    const lst = fs.lstatSync(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return "";
    const realFile = fs.realpathSync(fullPath);
    if (!isPathWithinPolicy(realFile, { allowedRoots: [realRoot] })) return "";
    if (lst.size === 0 || lst.size > 512 * 1024) return "";
    const text = redactSensitiveText(fs.readFileSync(realFile, "utf8").trim());
    const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated]` : text;
    return `<untrusted_repo_data source="${filename}">\n${clipped}\n</untrusted_repo_data>`;
  } catch {
    return "";
  }
}

function uniqueBounded(items: readonly string[], limit: number, maxLen = 280): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = redactSensitiveText(raw).replace(/\s+/g, " ").trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function buildHeuristicMemory(params: {
  sourceThreads: ProjectMemorySourceThread[];
  userPromptLines: string[];
  assistantLines: string[];
  gitLogLines: string[];
  docTexts: Array<{ name: string; text: string }>;
}): {
  achievedWork: string[];
  architectureNotes: string[];
  userPreferences: string[];
  doNotBreak: string[];
} {
  const achievedRaw: string[] = [];
  for (const line of params.gitLogLines.slice(0, 10)) {
    achievedRaw.push(`Git: ${line}`);
  }
  for (const line of params.assistantLines) {
    if (/completed|implemented|built|fixed|added|verified|released|تم\s+(بناء|تنفيذ|إصلاح|إضافة|التحقق)/i.test(line)) {
      achievedRaw.push(line.replace(/^\[Assistant\]\s*/i, ""));
    }
  }
  if (achievedRaw.length === 0) {
    for (const st of params.sourceThreads.slice(0, 5)) {
      if (st.title) achievedRaw.push(`Prior chat: ${st.title}`);
    }
  }

  const prefsRaw: string[] = [];
  const dnbRaw: string[] = [];
  for (const line of params.userPromptLines) {
    const cleaned = line.replace(/^\[User\]\s*/i, "").trim();
    if (/never|do not|don't|must not|always|prefer|use only|keep|لا\s+(تغيّر|تحذف|تكسر|تعدّل)|ممنوع|دائماً|يفضّل|احفظ|حافظ/i.test(cleaned)) {
      dnbRaw.push(cleaned);
    }
    if (cleaned.length >= 12) {
      prefsRaw.push(cleaned);
    }
  }

  const archRaw: string[] = [];
  for (const doc of params.docTexts) {
    const firstLines = doc.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 16 && !l.startsWith("#"))
      .slice(0, 3);
    for (const l of firstLines) {
      archRaw.push(`${doc.name}: ${l}`);
    }
  }

  return {
    achievedWork: uniqueBounded(achievedRaw, 16),
    architectureNotes: uniqueBounded(archRaw, 10),
    userPreferences: uniqueBounded(prefsRaw, 12),
    doNotBreak: uniqueBounded(dnbRaw, 12),
  };
}

/** Clean text on one line for the memory. A secret is hidden before the text is shortened. */
function shortLine(text: string, maxChars: number): string {
  const clean = redactSensitiveText(text).replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

const FINISHED_TASKS_IN_MEMORY = 12;
const OWNER_ANSWERS_IN_MEMORY = 8;

/**
 * Brings what the board proves into the project memory: finished and merged tasks, the owner's
 * answers and his lasting directives. It reads only the plugin's own database and writes nothing
 * when nothing changed. Notes from chats, Git and docs stay as the last sync left them.
 */
export function refreshProjectMemoryFromBoard(db: ExecutiveCenterDb, projectId: string): boolean {
  const ar = db.getLocale() === "ar";
  const { finishedTasks, ownerAnswers, ownerDirectives } = db.readBoardFacts(projectId);

  const achievedWork = finishedTasks.slice(0, FINISHED_TASKS_IN_MEMORY).map((task) => {
    const merge = task.merged
      ? ar ? " (دخل في المشروع)" : " (in the project)"
      : task.branchName
        ? ar ? " (لم يُسجَّل دخوله في المشروع)" : " (not recorded as in the project)"
        : "";
    return `${shortLine(task.title, 200)}${merge}`;
  });
  const older = finishedTasks.length - achievedWork.length;
  if (older > 0) achievedWork.push(ar ? `مهام منجزة أقدم: ${older}` : `Older finished tasks: ${older}`);

  const answers = new Map<string, string>();
  for (const { question, answer, pressed } of ownerAnswers) {
    const asked = shortLine(question, 110);
    if (answers.size === OWNER_ANSWERS_IN_MEMORY) break;
    if (answers.has(asked)) continue;
    const said = shortLine(asHeMeant((answer ?? "").replace(/^Manual: /gm, "").trim().replace(/\n+/g, "; "), pressed, ar), 150);
    answers.set(
      asked,
      ar ? `قرار المالك: ${said} (السؤال: ${asked})` : `Owner decision: ${said} (question: ${asked})`,
    );
  }
  const directives = ownerDirectives.map(({ actionKind, summary, taskTitle }) => {
    const label =
      actionKind === "request_changes"
        ? ar ? "طلب المالك تعديلاً" : "Owner asked for a change"
        : ar ? "قرار المالك" : "Owner decision";
    const task = taskTitle ? ` (${ar ? "المهمة" : "task"}: ${shortLine(taskTitle, 70)})` : "";
    return `${label}: ${shortLine(summary, 200)}${task}`;
  });
  return db.saveBoardFacts(projectId, {
    achievedWork,
    userPreferences: [...answers.values(), ...directives],
  });
}

const firstSyncs = new Map<string, Promise<unknown>>();

/**
 * The project memory with the present facts of the board. A project whose chats, Git and docs were
 * never read gets that first. With a slow host the caller waits `maxWaitMs` at most; the reading
 * then goes on in the background for the next one.
 */
export async function loadProjectMemory(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  maxWaitMs = 60_000,
): Promise<ProjectMemory | null> {
  refreshProjectMemoryFromBoard(db, projectId);
  const stored = db.getProjectMemory(projectId);
  // `syncedAt` 0: so far only pinned rules, a checkpoint or board facts are stored.
  if (stored && stored.syncedAt > 0) return stored;

  let sync = firstSyncs.get(projectId);
  if (!sync) {
    sync = syncProjectMemory(room, db, projectId)
      .catch((err) =>
        room.log.warn(`Project memory sync failed for ${projectId}: ${redactSensitiveText(String(err)).slice(0, 200)}`),
      )
      .finally(() => firstSyncs.delete(projectId));
    firstSyncs.set(projectId, sync);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise((resolve) => (timer = setTimeout(resolve, maxWaitMs)));
  await Promise.race([sync, limit]);
  clearTimeout(timer);
  return db.getProjectMemory(projectId);
}

/**
 * Project memory for a message without a hard length limit. The owner's rules and preferences are
 * always complete; `maxChars` only limits the finished work and the notes behind them.
 */
export function formatProjectMemoryForPrompt(
  memory: ProjectMemory | null | undefined,
  opts?: { maxChars?: number },
): string {
  if (!memory) return "";
  const maxChars = opts?.maxChars ?? 2000;
  const rules = [
    `## Existing Project Memory (${memory.sourceThreads.length} prior chats absorbed${memory.gitBranch ? `, branch=${memory.gitBranch}` : ""}${memory.gitHeadSha ? `, HEAD=${memory.gitHeadSha.slice(0, 8)}` : ""})`,
    formatOwnerRulesForPrompt(memory),
  ].join("\n\n");

  // History gets what the rules leave, but always a third of the limit.
  let left = Math.max(maxChars - rules.length, Math.floor(maxChars / 3));
  const history = [
    {
      title:
        "### Already Achieved (DO NOT REBUILD OR OVERWRITE; every finished task: hq_read_project_history action=finished_tasks)",
      items: memory.achievedWork,
    },
    { title: "### Architecture Notes", items: memory.architectureNotes },
  ].map(({ title, items }) => {
    const lines: string[] = [];
    for (const item of items) {
      if (item.length + 3 > left) break;
      lines.push(item);
      left -= item.length + 3;
    }
    if (items.length === 0) return "";
    const more = items.length - lines.length;
    return [
      title,
      ...lines.map((x) => `- ${x}`),
      more > 0 ? `- (${more} more: hq_read_project_history)` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [rules, ...history].filter(Boolean).join("\n\n");
}

/**
 * Reads prior Cloudroom project chats, prompt history, git log, and project docs
 * (read-only, secret-redacted) and caches a structured ProjectMemory record.
 */
export async function syncProjectMemory(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  opts?: { force?: boolean },
): Promise<ProjectMemory> {
  const project = db.getProject(projectId);
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  refreshProjectMemoryFromBoard(db, projectId);
  const existing = db.getProjectMemory(projectId);
  const priorThreads = await collectPriorProjectThreads(room, db, projectId);
  const topThreads = priorThreads.slice(0, 12);

  const sourceThreads: ProjectMemorySourceThread[] = [];
  const transcriptBlocks: string[] = [];
  const userPromptLines: string[] = [];
  const assistantLines: string[] = [];

  for (const t of topThreads) {
    const info = await readThreadSummaryLines(room, t.id);
    const title = redactSensitiveText(String(t.title ?? t.id));
    sourceThreads.push({
      threadId: t.id,
      title: title.slice(0, 180),
      updatedAt: Number(t.updatedAt ?? t.createdAt ?? 0),
      messageCount: info.messageCount,
      archived: t.archivedAt != null,
      snippet: info.snippet,
    });
    for (const ln of info.lines) {
      if (ln.startsWith("[User]")) userPromptLines.push(ln);
      else assistantLines.push(ln);
    }
    if (info.lines.length > 0) {
      transcriptBlocks.push(
        `Thread "${title.slice(0, 80)}" (${t.id}):\n${info.lines.join("\n")}`,
      );
    }
  }

  // Also fetch project-level prompt history when supported
  const historyLines: string[] = [];
  if (typeof room.sdk?.projects?.promptHistory === "function") {
    try {
      const history = await room.sdk.projects.promptHistory({ projectId, limit: 20 } as never);
      const list = Array.isArray(history) ? history : [];
      for (const entry of list.slice(0, 20)) {
        const inputs = (entry as { input?: Array<{ type?: string; text?: string }> })?.input;
        const text = Array.isArray(inputs)
          ? inputs
              .filter((p) => p?.type === "text" && p.text)
              .map((p) => p.text!.trim())
              .join(" ")
          : "";
        if (text) {
          const clean = redactSensitiveText(text).replace(/\s+/g, " ").trim().slice(0, 240);
          historyLines.push(clean);
          userPromptLines.push(`[User] ${clean}`);
        }
      }
    } catch {
      // Optional SDK method.
    }
  }

  // Read local git reality & safe documentation excerpts
  let gitHeadSha: string | null = null;
  let gitBranch: string | null = null;
  let gitLogLines: string[] = [];
  const docTexts: Array<{ name: string; text: string }> = [];

  if (project.sourcePath && fs.existsSync(project.sourcePath)) {
    const inside = await runGit(project.sourcePath, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.ok && inside.stdout === "true") {
      const head = await runGit(project.sourcePath, ["rev-parse", "HEAD"]);
      if (head.ok && head.stdout) gitHeadSha = head.stdout.slice(0, 64);
      const branch = await runGit(project.sourcePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch.ok && branch.stdout) gitBranch = branch.stdout.slice(0, 120);
      const log = await runGit(project.sourcePath, [
        "log",
        "-n",
        "20",
        "--pretty=format:%h %cs %s",
      ]);
      if (log.ok && log.stdout) {
        gitLogLines = log.stdout
          .split(/\r?\n/)
          .map((l) => redactSensitiveText(l.trim()))
          .filter(Boolean);
      }
    }
    for (const filename of ["AGENTS.md", "CLAUDE.md", "README.md"]) {
      const excerpt = readSafeProjectDocExcerpt(project.sourcePath, filename, 1500);
      if (excerpt) docTexts.push({ name: filename, text: excerpt });
    }
  }

  const fingerprintInput = JSON.stringify({
    threads: sourceThreads.map((t) => [t.threadId, t.updatedAt, t.messageCount]),
    gitHeadSha,
    gitBranch,
    historyCount: historyLines.length,
    docs: docTexts.map((d) => [d.name, d.text.length]),
  });
  const sourceFingerprint = createHash("sha256")
    .update(fingerprintInput)
    .digest("hex")
    .slice(0, 16);

  if (!opts?.force && existing && existing.sourceFingerprint === sourceFingerprint && existing.syncedAt > 0) {
    return db.getProjectMemory(projectId) ?? existing;
  }

  let extracted = buildHeuristicMemory({
    sourceThreads,
    userPromptLines,
    assistantLines,
    gitLogLines,
    docTexts,
  });
  let usedAi = false;

  const aiComplete = room.experimental_aiServices?.complete;
  const hasRichInput =
    transcriptBlocks.length > 0 ||
    historyLines.length > 0 ||
    gitLogLines.length > 0 ||
    docTexts.length > 0;

  if (typeof aiComplete === "function" && hasRichInput) {
    const ar = db.getLocale() === "ar";
    const prompt = [
      `Synthesize an accurate, non-fabricated brownfield Project Memory in ${ar ? "Arabic (keeping code/paths/identifiers verbatim and Western digits 0-9)" : "English (Western digits 0-9)"}.`,
      "Return ONLY facts strictly grounded in the provided prior chats, git commits, and docs. Never invent features or secrets.",
      `Project: ${project.name} (${project.projectId})`,
      gitLogLines.length > 0 ? `Recent git commits:\n${gitLogLines.slice(0, 20).join("\n")}` : "",
      docTexts.length > 0
        ? `Docs:\n${docTexts.map((d) => `--- ${d.name} ---\n${d.text}`).join("\n\n")}`
        : "",
      historyLines.length > 0 ? `Recent prompt history:\n${historyLines.slice(0, 15).map((h) => `- ${h}`).join("\n")}` : "",
      transcriptBlocks.length > 0 ? `Prior chat outlines:\n${transcriptBlocks.join("\n\n").slice(0, 9000)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const raw = await completeWithAiServicesFailover(room, db, {
        logLabel: "Project memory synthesis",
        prompt,
        outputSchema: PROJECT_MEMORY_SCHEMA as unknown as Record<string, never>,
        reasoningEffort: "low",
        timeoutMs: 30_000,
      });
      const obj = (raw ?? {}) as Record<string, unknown>;
      const toArr = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)) : []);
      const achieved = uniqueBounded(toArr(obj.achievedWork), 20);
      const arch = uniqueBounded(toArr(obj.architectureNotes), 16);
      const prefs = uniqueBounded(toArr(obj.userPreferences), 16);
      const dnb = uniqueBounded(toArr(obj.doNotBreak), 16);
      if (achieved.length + arch.length + prefs.length + dnb.length > 0) {
        extracted = {
          achievedWork: achieved.length > 0 ? achieved : extracted.achievedWork,
          architectureNotes: arch.length > 0 ? arch : extracted.architectureNotes,
          userPreferences: prefs.length > 0 ? prefs : extracted.userPreferences,
          doNotBreak: dnb.length > 0 ? dnb : extracted.doNotBreak,
        };
        usedAi = true;
      }
    } catch (err) {
      room.log.warn(`Project memory AI synthesis failed for ${projectId}, using heuristic fallback: ${String(err)}`);
    }
  }

  // Lightly feed top extracted preferences into adaptive taste profile (max 5 bounded traits).
  for (const pref of extracted.userPreferences.slice(0, 5)) {
    const trait = cutAtWord(pref.replace(/[^\p{L}\p{N}\s_-]/gu, "").trim(), 60);
    if (trait.length >= 6) {
      db.upsertTastePreference({
        projectId,
        trait,
        category: "imported_chat",
        weight: 1,
        evidence: "Extracted from prior project chats",
      });
    }
  }

  // Read again: the owner may have saved new rules, or a checkpoint was made, while this sync ran.
  const current = db.getProjectMemory(projectId);
  const saved = db.upsertProjectMemory({
    projectId,
    achievedWork: extracted.achievedWork,
    architectureNotes: extracted.architectureNotes,
    userPreferences: extracted.userPreferences,
    doNotBreak: extracted.doNotBreak,
    pinnedOwnerRules: current?.pinnedOwnerRules ?? "",
    sourceThreads,
    gitHeadSha,
    gitBranch,
    checkpointRef: current?.checkpointRef ?? null,
    checkpointSha: current?.checkpointSha ?? null,
    checkpointCreatedAt: current?.checkpointCreatedAt ?? null,
    sourceFingerprint,
    syncedAt: Date.now(),
    usedAi,
  });

  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "project_memory_synced",
    summary: sayInBoardLanguage(db)(
      `راجع الفريق ما أُنجز في المشروع من قبل. المحادثات: ${sourceThreads.length}، والأعمال المنجزة: ${extracted.achievedWork.length}.`,
      `The team went through what was done in the project before. Chats: ${sourceThreads.length}, finished work: ${extracted.achievedWork.length}.`,
    ),
  });
  publishSnapshot(room, db);
  return saved;
}

/**
 * Gives every list of a tool answer its own share of room, takes whole entries from its front, and
 * says how many are left out. Room that one list does not need goes to the next.
 */
function fitLists(
  lists: ReadonlyArray<readonly [name: string, items: readonly unknown[], maxChars: number]>,
): Record<string, unknown> {
  const shown: Record<string, unknown[]> = {};
  const notShown: Record<string, number> = {};
  let left = 0;
  for (const [name, items, maxChars] of lists) {
    left += maxChars;
    const taken: unknown[] = [];
    for (const item of items) {
      const size = JSON.stringify(item, null, 2).length + 8;
      if (size > left) break;
      left -= size;
      taken.push(item);
    }
    shown[name] = taken;
    if (taken.length < items.length) notShown[name] = items.length - taken.length;
  }
  return Object.keys(notShown).length > 0 ? { ...shown, notShown } : shown;
}

/**
 * Tool handler for `hq_read_project_history`.
 * Enforces strict project scoping so agents cannot inspect another project's threads.
 */
export async function readProjectChatHistoryForTool(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    projectId: string;
    action: "summary" | "finished_tasks" | "read_thread";
    threadId?: string;
  },
): Promise<Record<string, unknown>> {
  const project = db.getProject(input.projectId);
  if (!project) {
    throw new Error(`Project not found: ${input.projectId}`);
  }

  if (input.action === "summary") {
    const memory = await loadProjectMemory(room, db, input.projectId);
    if (!memory) throw new Error("The project memory could not be read right now. Try again later.");
    // The owner's rules are always whole. Only the lists after them are shortened.
    return {
      ok: true,
      projectId: input.projectId,
      projectName: project.name,
      pinnedOwnerRules: memory.pinnedOwnerRules,
      doNotBreak: memory.doNotBreak,
      userPreferences: memory.userPreferences,
      gitBranch: memory.gitBranch,
      gitHeadSha: memory.gitHeadSha,
      checkpointRef: memory.checkpointRef,
      ...fitLists([
        ["achievedWork", memory.achievedWork, 3000],
        [
          "recentOwnerDirectives",
          db.listOwnerDirectives({ projectId: input.projectId, limit: 15 }).map((d) => ({
            id: d.id,
            actionKind: d.actionKind,
            taskId: d.taskId,
            summary: d.summary,
            details: shortLine(d.details, 300),
            createdAt: d.createdAt,
          })),
          2000,
        ],
        ["architectureNotes", memory.architectureNotes, 1500],
        [
          "priorThreads",
          memory.sourceThreads.map((t) => ({
            threadId: t.threadId,
            title: t.title,
            updatedAt: t.updatedAt,
            archived: t.archived,
            messageCount: t.messageCount,
          })),
          1500,
        ],
      ]),
    };
  }

  if (input.action === "finished_tasks") {
    const tasks = db.readBoardFacts(input.projectId).finishedTasks.map((task) => {
      const merge = task.merged
        ? " (merged)"
        : task.branchName
          ? ` (no merge recorded, branch ${task.branchName})`
          : "";
      return `${shortLine(task.title, 200)}${merge}`;
    });
    return {
      ok: true,
      projectId: input.projectId,
      order: "newest first",
      ...fitLists([["finishedTasks", tasks, 14_000]]),
    };
  }

  const threadId = input.threadId?.trim();
  if (!threadId) {
    throw new Error("threadId is required when action='read_thread'.");
  }

  // Strictly verify the requested thread belongs to `input.projectId`.
  let threadProjectId: string | null = null;
  if (typeof room.sdk?.threads?.get === "function") {
    try {
      const meta = await room.sdk.threads.get({ threadId });
      threadProjectId = (meta as { projectId?: string | null } | null)?.projectId ?? null;
    } catch {
      threadProjectId = null;
    }
  }
  const knownInMemory = db
    .getProjectMemory(input.projectId)
    ?.sourceThreads.some((t) => t.threadId === threadId);
  if (threadProjectId && threadProjectId !== input.projectId) {
    throw new Error("Access denied: requested thread belongs to a different project.");
  }
  if (!threadProjectId && !knownInMemory) {
    throw new Error("Thread not found inside this project.");
  }

  const detail = await readThreadSummaryLines(room, threadId);
  return {
    ok: true,
    projectId: input.projectId,
    threadId,
    messageCount: detail.messageCount,
    excerpt: detail.lines.join("\n").slice(0, 6000),
  };
}
