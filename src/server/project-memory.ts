import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  ProjectMemory,
  ProjectMemorySourceThread,
} from "../shared/model";
import type { CommandCenterDb } from "./db";
import { isPathWithinPolicy, isSensitiveLocalFile } from "./evidence-media";
import { redactSensitiveText } from "./redaction";

export { redactSensitiveText };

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

function formatCheckpointTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

export type SafetyCheckpointResult = {
  ok: boolean;
  checkpointRef: string | null;
  checkpointSha: string | null;
  dirtyCheckpointRef: string | null;
  dirtyFileCount: number;
  error?: string;
};

/**
 * Creates a non-destructive private Git ref pointing to HEAD under
 * `refs/command-center/checkpoints/<ts>` without polluting `git branch` or `git tag`.
 * When uncommitted changes exist, also saves them via `git stash create` under
 * `refs/command-center/dirty-checkpoints/<ts>` without touching the working tree.
 */
export async function createProjectSafetyCheckpoint(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  reason = "manual",
): Promise<SafetyCheckpointResult> {
  const project = db.getProject(projectId);
  if (!project || !project.sourcePath || !fs.existsSync(project.sourcePath)) {
    return {
      ok: false,
      checkpointRef: null,
      checkpointSha: null,
      dirtyCheckpointRef: null,
      dirtyFileCount: 0,
      error: "Project has no accessible local directory.",
    };
  }

  const cwd = project.sourcePath;
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return {
      ok: false,
      checkpointRef: null,
      checkpointSha: null,
      dirtyCheckpointRef: null,
      dirtyFileCount: 0,
      error: "Project directory is not a Git repository.",
    };
  }

  const headRes = await runGit(cwd, ["rev-parse", "HEAD"]);
  if (!headRes.ok || !headRes.stdout) {
    return {
      ok: false,
      checkpointRef: null,
      checkpointSha: null,
      dirtyCheckpointRef: null,
      dirtyFileCount: 0,
      error: "Repository has no HEAD commit yet.",
    };
  }

  const headSha = headRes.stdout.slice(0, 64);
  const stamp = formatCheckpointTimestamp();
  const checkpointRef = `refs/command-center/checkpoints/${stamp}`;
  const updateRes = await runGit(cwd, ["update-ref", checkpointRef, headSha]);
  if (!updateRes.ok) {
    return {
      ok: false,
      checkpointRef: null,
      checkpointSha: null,
      dirtyCheckpointRef: null,
      dirtyFileCount: 0,
      error: updateRes.stderr.slice(0, 200) || "Could not create checkpoint ref.",
    };
  }

  let dirtyFileCount = 0;
  let dirtyCheckpointRef: string | null = null;
  const statusRes = await runGit(cwd, ["status", "--porcelain"]);
  if (statusRes.ok && statusRes.stdout) {
    const lines = statusRes.stdout.split(/\r?\n/).filter(Boolean);
    dirtyFileCount = lines.length;
    if (dirtyFileCount > 0) {
      const stashRes = await runGit(cwd, ["stash", "create", `command-center checkpoint (${reason})`]);
      if (stashRes.ok && stashRes.stdout) {
        const ref = `refs/command-center/dirty-checkpoints/${stamp}`;
        const dirtyUpdate = await runGit(cwd, ["update-ref", ref, stashRes.stdout]);
        if (dirtyUpdate.ok) {
          dirtyCheckpointRef = ref;
        }
      }
    }
  }

  const now = Date.now();
  db.updateProjectMemoryCheckpoint(projectId, {
    ref: checkpointRef,
    sha: headSha,
    createdAt: now,
  });
  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "git_safety_checkpoint",
    summary: `Saved Git safety checkpoint ${checkpointRef} (${headSha.slice(0, 8)})${dirtyFileCount > 0 ? ` + ${dirtyFileCount} uncommitted file(s)` : ""} [${reason}].`,
  });
  room.realtime?.publish?.("state-changed", db.getSnapshot());
  return {
    ok: true,
    checkpointRef,
    checkpointSha: headSha,
    dirtyCheckpointRef,
    dirtyFileCount,
  };
}

type ListedThreadLike = {
  id: string;
  title?: string | null;
  visibility?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  updatedAt?: number | null;
  createdAt?: number | null;
};

async function collectPriorProjectThreads(
  room: RoomPluginApi,
  db: CommandCenterDb,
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
  for (const [archived, limit] of [
    [false, 30],
    [true, 15],
  ] as const) {
    try {
      const res = await room.sdk.threads.list({
        projectId,
        archived,
        includeHidden: false,
        limit,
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

export function formatProjectMemoryForPrompt(
  memory: ProjectMemory | null | undefined,
  opts?: { maxChars?: number },
): string {
  if (!memory) return "";
  const maxChars = opts?.maxChars ?? 2000;
  const parts: string[] = [
    `## Existing Project Memory (${memory.sourceThreads.length} prior chats absorbed${memory.gitBranch ? `, branch=${memory.gitBranch}` : ""}${memory.gitHeadSha ? `, HEAD=${memory.gitHeadSha.slice(0, 8)}` : ""})`,
  ];
  if (memory.pinnedOwnerRules.trim()) {
    parts.push(`### Pinned Owner Rules (MUST FOLLOW)\n${memory.pinnedOwnerRules.trim()}`);
  }
  if (memory.achievedWork.length > 0) {
    parts.push(`### Already Achieved (DO NOT REBUILD OR OVERWRITE)\n${memory.achievedWork.map((x) => `- ${x}`).join("\n")}`);
  }
  if (memory.userPreferences.length > 0) {
    parts.push(`### User Preferences & Prior Requests\n${memory.userPreferences.map((x) => `- ${x}`).join("\n")}`);
  }
  if (memory.doNotBreak.length > 0) {
    parts.push(`### Do Not Break\n${memory.doNotBreak.map((x) => `- ${x}`).join("\n")}`);
  }
  if (memory.architectureNotes.length > 0) {
    parts.push(`### Architecture Notes\n${memory.architectureNotes.map((x) => `- ${x}`).join("\n")}`);
  }
  parts.push(
    "CRITICAL BROWNFIELD RULE: Build incrementally on top of existing work. Never rewrite, delete, or overwrite completed features or contradict user preferences above without explicit owner approval via hq_ask_owner_decision.",
  );
  const out = parts.join("\n\n");
  return out.length > maxChars ? `${out.slice(0, maxChars - 3)}...` : out;
}

/**
 * Reads prior Cloudroom project chats, prompt history, git log, and project docs
 * (read-only, secret-redacted) and caches a structured ProjectMemory record.
 */
export async function syncProjectMemory(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  opts?: { force?: boolean },
): Promise<ProjectMemory> {
  const project = db.getProject(projectId);
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const existing = db.getProjectMemory(projectId);
  const priorThreads = await collectPriorProjectThreads(room, db, projectId);
  const topThreads = priorThreads.slice(0, 12);

  const sourceThreads: ProjectMemorySourceThread[] = [];
  const transcriptBlocks: string[] = [];
  const userPromptLines: string[] = [];
  const assistantLines: string[] = [];

  for (const t of topThreads) {
    const info = await readThreadSummaryLines(room, t.id);
    sourceThreads.push({
      threadId: t.id,
      title: String(t.title ?? t.id).slice(0, 180),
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
        `Thread "${String(t.title ?? t.id).slice(0, 80)}" (${t.id}):\n${info.lines.join("\n")}`,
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
    return existing;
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
      const raw = await aiComplete({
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
    const trait = pref.replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().slice(0, 60);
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

  const saved = db.upsertProjectMemory({
    projectId,
    achievedWork: extracted.achievedWork,
    architectureNotes: extracted.architectureNotes,
    userPreferences: extracted.userPreferences,
    doNotBreak: extracted.doNotBreak,
    pinnedOwnerRules: existing?.pinnedOwnerRules ?? "",
    sourceThreads,
    gitHeadSha,
    gitBranch,
    checkpointRef: existing?.checkpointRef ?? null,
    checkpointSha: existing?.checkpointSha ?? null,
    checkpointCreatedAt: existing?.checkpointCreatedAt ?? null,
    sourceFingerprint,
    syncedAt: Date.now(),
    usedAi,
  });

  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "project_memory_synced",
    summary: `Synced project memory (${sourceThreads.length} prior chats, ${extracted.achievedWork.length} achieved items, usedAi=${usedAi}).`,
  });
  room.realtime?.publish?.("state-changed", db.getSnapshot());
  return saved;
}

/**
 * Tool handler for `hq_read_project_history`.
 * Enforces strict project scoping so agents cannot inspect another project's threads.
 */
export async function readProjectChatHistoryForTool(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: { projectId: string; action: "summary" | "read_thread"; threadId?: string },
): Promise<Record<string, unknown>> {
  const project = db.getProject(input.projectId);
  if (!project) {
    throw new Error(`Project not found: ${input.projectId}`);
  }

  if (input.action === "summary") {
    const memory = db.getProjectMemory(input.projectId) ?? (await syncProjectMemory(room, db, input.projectId));
    return {
      ok: true,
      projectId: input.projectId,
      projectName: project.name,
      pinnedOwnerRules: memory.pinnedOwnerRules,
      achievedWork: memory.achievedWork,
      architectureNotes: memory.architectureNotes,
      userPreferences: memory.userPreferences,
      doNotBreak: memory.doNotBreak,
      gitBranch: memory.gitBranch,
      gitHeadSha: memory.gitHeadSha,
      checkpointRef: memory.checkpointRef,
      recentOwnerDirectives: db.listOwnerDirectives({
        projectId: input.projectId,
        limit: 15,
      }),
      priorThreads: memory.sourceThreads.map((t) => ({
        threadId: t.threadId,
        title: t.title,
        updatedAt: t.updatedAt,
        archived: t.archived,
        messageCount: t.messageCount,
      })),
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
