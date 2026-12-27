import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  ApprovalPackage,
  EvidenceAttachment,
  EvidenceAttachmentKind,
} from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";
import {
  IMAGE_EXTENSIONS,
  MEDIA_MIME_TYPES,
  TEXT_REPORT_EXTENSIONS,
  VIDEO_EXTENSIONS,
  extractFileExtension,
  isPathWithinPolicy,
  isSafeAbsoluteLocalPath,
  isSafeExternalWorkerArtifactPath,
  isSensitiveLocalFile,
} from "./evidence-media";

const KNOWN_ASSET_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|apk|aab|zip|7z|tar\.gz|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt)$/i;

const MD_IMAGE_RE = /!\[([^\]]*)\]\((?:<([^>]+)>|([^)\s]+))\)/g;
const MD_LINK_RE = /(?<!!)\[([^\]]+)\]\((?:<([^>]+)>|([^)\s]+))\)/g;
const ABS_WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'`<>()[\]{}|,;]+?\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|apk|aab|zip|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt)/gi;
const ABS_POSIX_PATH_RE = /\/(?:Users|home|tmp|var|private|opt|srv|mnt)\/[^\s"'`<>()[\]{}|,;]+?\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|apk|aab|zip|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt)/gi;
const REL_CONTEXT_DIR_RE = /(?:^|[\s(`])((?:\.?[A-Za-z0-9_-]+[\\/])+(?:[A-Za-z0-9._-]+[\\/])+)/g;
const REL_FILE_RE = /(?:^|[\s(`"'،,:])([A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)*\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|apk|aab|zip|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt))(?=$|[\s)`"',.;:،])/gi;

const CAVEAT_RE =
  /\b(HOLD|warning|caveat|not tested|simulation only|mock|untested|limitation|blocked|disabled)\b|تحذير|محاكاة|دون أجهزة فعلية|لم يُختبر|غير مكتمل|معطّل|معطلة|توقف|موقوف/i;

function classifyAttachmentKind(target: string, isMarkdownImage = false): EvidenceAttachmentKind {
  if (/^https?:\/\//i.test(target)) {
    const ext = extractFileExtension(target.split("?")[0] ?? "");
    if (isMarkdownImage || IMAGE_EXTENSIONS.has(ext)) return "image";
    if (VIDEO_EXTENSIONS.has(ext)) return "video";
    return "link";
  }
  const ext = extractFileExtension(target);
  if (isMarkdownImage || IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (TEXT_REPORT_EXTENSIONS.has(ext)) return "report";
  return "file";
}

function stableAttachmentId(seed: string): string {
  let hash = 0x811c9dc5;
  for (const ch of seed.toLowerCase()) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193);
  }
  return `att_${(hash >>> 0).toString(36)}`;
}

function cleanTarget(raw: string): string {
  return raw.trim().replace(/^<|>$/g, "").replace(/[.,;:]+$/, "");
}

function tryResolveLocalFile(
  candidate: string,
  roots: readonly string[],
  opts?: { allowSafeExternal?: boolean },
): { realPath: string; sizeBytes: number } | null {
  const cleaned = cleanTarget(candidate);
  if (!cleaned || cleaned.includes("\0") || /^https?:\/\//i.test(cleaned)) return null;

  const isAbs = isSafeAbsoluteLocalPath(cleaned);
  const probes: string[] = [];
  if (isAbs) {
    probes.push(cleaned);
  } else if (!cleaned.startsWith("/") && !cleaned.startsWith("\\") && !cleaned.includes("..")) {
    for (const root of roots) {
      if (root && isSafeAbsoluteLocalPath(root)) {
        probes.push(path.join(root, cleaned));
      }
    }
  }

  for (const probe of probes) {
    try {
      const normalized = /^[A-Za-z]:[\\/]/.test(probe)
        ? path.win32.normalize(probe.replaceAll("/", "\\"))
        : path.normalize(probe);
      if (!fs.existsSync(normalized)) continue;
      const realPath = fs.realpathSync(normalized);
      if (isSensitiveLocalFile(realPath)) continue;
      const withinRoots = roots.length > 0 && isPathWithinPolicy(realPath, { allowedRoots: roots });
      const safeExternal = Boolean(
        isAbs && opts?.allowSafeExternal && isSafeExternalWorkerArtifactPath(realPath),
      );
      if (!withinRoots && !safeExternal) {
        continue;
      }
      const st = fs.statSync(realPath);
      if (st.isFile()) {
        return { realPath, sizeBytes: st.size };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function collectCandidateRoots(
  text: string,
  opts: { projectRoot?: string | null; worktreeRoot?: string | null },
): string[] {
  const baseRoots: string[] = [];
  if (opts.worktreeRoot && isSafeAbsoluteLocalPath(opts.worktreeRoot)) {
    baseRoots.push(opts.worktreeRoot);
  }
  if (opts.projectRoot && isSafeAbsoluteLocalPath(opts.projectRoot)) {
    baseRoots.push(opts.projectRoot);
  }

  const contextDirs: string[] = [];
  REL_CONTEXT_DIR_RE.lastIndex = 0;
  let dirMatch: RegExpExecArray | null;
  while ((dirMatch = REL_CONTEXT_DIR_RE.exec(text)) !== null) {
    const dir = (dirMatch[1] ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
    if (!dir || dir.includes("..") || dir.includes(":")) continue;
    contextDirs.push(dir);
    if (contextDirs.length >= 6) break;
  }

  const expanded: string[] = [...baseRoots];
  for (const root of baseRoots) {
    for (const dir of contextDirs) {
      expanded.push(path.join(root, dir));
    }
  }
  return [...new Set(expanded)];
}

/**
 * Extracts structured image, video, report, file, and external link attachments
 * from Markdown reports and worker replies (including angle-bracketed Windows paths
 * like `[Download APK](<C:/projects/.../app-release.apk>)` and relative paths).
 */
export function extractAttachmentsFromText(
  text: string,
  opts: { projectRoot?: string | null; worktreeRoot?: string | null } = {},
): EvidenceAttachment[] {
  if (!text || !text.trim()) return [];

  const roots = collectCandidateRoots(text, opts);
  const byKey = new Map<string, EvidenceAttachment>();

  const register = (rawLabel: string, rawTarget: string, isMdImage: boolean) => {
    if (byKey.size >= 24) return;
    const target = cleanTarget(rawTarget);
    if (!target) return;

    if (/^https?:\/\//i.test(target)) {
      if (target.includes("/api/v1/plugins/thread-pages/")) return;
      const key = `url:${target.toLowerCase()}`;
      if (byKey.has(key)) return;
      byKey.set(key, {
        id: stableAttachmentId(key),
        kind: classifyAttachmentKind(target, isMdImage),
        label: (rawLabel || target).slice(0, 180),
        path: null,
        url: target.slice(0, 1000),
        mimeType: null,
        sizeBytes: null,
        caption: "",
      });
      return;
    }

    const resolved = tryResolveLocalFile(target, roots, {
      allowSafeExternal: isSafeAbsoluteLocalPath(target),
    });
    if (!resolved) {
      // Keep explicit Markdown links/images pointing to absolute local paths even if
      // temporarily unverified on disk? No — only show real existing local files
      // except keep relative/explicit hint if it's a report/file? Skipping missing
      // files avoids broken thumbnails and dead "open" buttons!
      return;
    }

    const key = `path:${resolved.realPath.replaceAll("\\", "/").toLowerCase()}`;
    if (byKey.has(key)) return;
    const ext = extractFileExtension(resolved.realPath);
    const kind = classifyAttachmentKind(resolved.realPath, isMdImage);
    byKey.set(key, {
      id: stableAttachmentId(key),
      kind,
      label: (rawLabel?.trim() || path.basename(resolved.realPath)).slice(0, 180),
      path: resolved.realPath,
      url: null,
      mimeType: MEDIA_MIME_TYPES[ext] ?? null,
      sizeBytes: resolved.sizeBytes,
      caption: "",
    });
  };

  MD_IMAGE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MD_IMAGE_RE.exec(text)) !== null) {
    register(m[1] ?? "", m[2] ?? m[3] ?? "", true);
  }

  MD_LINK_RE.lastIndex = 0;
  while ((m = MD_LINK_RE.exec(text)) !== null) {
    register(m[1] ?? "", m[2] ?? m[3] ?? "", false);
  }

  ABS_WIN_PATH_RE.lastIndex = 0;
  while ((m = ABS_WIN_PATH_RE.exec(text)) !== null) {
    const p = m[0] ?? "";
    register(path.basename(p), p, false);
  }

  ABS_POSIX_PATH_RE.lastIndex = 0;
  while ((m = ABS_POSIX_PATH_RE.exec(text)) !== null) {
    const p = m[0] ?? "";
    register(path.basename(p), p, false);
  }

  REL_FILE_RE.lastIndex = 0;
  while ((m = REL_FILE_RE.exec(text)) !== null) {
    const rel = m[1] ?? "";
    if (!KNOWN_ASSET_EXT_RE.test(rel)) continue;
    register(path.basename(rel), rel, false);
  }

  return Array.from(byKey.values());
}

export function mergeAttachments(
  ...groups: ReadonlyArray<readonly EvidenceAttachment[]>
): EvidenceAttachment[] {
  const seen = new Map<string, EvidenceAttachment>();
  for (const group of groups) {
    for (const att of group) {
      const key = att.path
        ? `path:${att.path.replaceAll("\\", "/").toLowerCase()}`
        : att.url
          ? `url:${att.url.toLowerCase()}`
          : `id:${att.id}`;
      if (!seen.has(key)) {
        seen.set(key, att);
      } else {
        // Prefer richer label/size when merging explicit + extracted.
        const prev = seen.get(key)!;
        seen.set(key, {
          ...prev,
          label: prev.label.length >= att.label.length ? prev.label : att.label,
          sizeBytes: prev.sizeBytes ?? att.sizeBytes,
          mimeType: prev.mimeType ?? att.mimeType,
          caption: prev.caption || att.caption,
        });
      }
      if (seen.size >= 24) return Array.from(seen.values());
    }
  }
  return Array.from(seen.values());
}

/**
 * Extracts crisp verification bullet highlights and caveat/warning lines
 * from worker replies and evidence details.
 */
export function extractHighlightsAndCaveats(
  text: string,
  criticSummary = "",
): { highlights: string[]; caveats: string[] } {
  const highlights: string[] = [];
  const caveats: string[] = [];
  const seenH = new Set<string>();
  const seenC = new Set<string>();

  const pushHighlight = (raw: string) => {
    const clean = raw
      .replace(/^\s*[-*•]\s*/, "")
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 220);
    if (!clean || clean.length < 8 || seenH.has(clean)) return;
    seenH.add(clean);
    highlights.push(clean);
  };

  const pushCaveat = (raw: string) => {
    const clean = raw
      .replace(/^\s*[-*•]\s*/, "")
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 260);
    if (!clean || clean.length < 8 || seenC.has(clean)) return;
    seenC.add(clean);
    caveats.push(clean);
  };

  if (criticSummary && CAVEAT_RE.test(criticSummary)) {
    pushCaveat(criticSummary);
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip raw markdown link-only lines.
    if (/^\[[^\]]+\]\([^)]+\)(?:\s*[·|]\s*\[[^\]]+\]\([^)]+\))*$/.test(trimmed)) {
      continue;
    }
    if (CAVEAT_RE.test(trimmed)) {
      if (caveats.length < 5) pushCaveat(trimmed);
      continue;
    }
    if (/^[-*•]\s+/.test(trimmed) && highlights.length < 6) {
      pushHighlight(trimmed);
    }
  }

  // If no bullets were present, lift up to 3 concise factual sentences from details.
  if (highlights.length === 0 && text.trim()) {
    const sentences = text
      .replace(/\[[^\]]+\]\([^)]+\)/g, "")
      .split(/(?<=[.!؟])\s+|\n+/)
      .map((s) => s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim())
      .filter((s) => s.length >= 16 && s.length <= 220);
    for (const s of sentences) {
      if (CAVEAT_RE.test(s)) {
        if (caveats.length < 5) pushCaveat(s);
      } else if (highlights.length < 4) {
        pushHighlight(s);
      }
    }
  }

  return { highlights, caveats };
}

const APPROVAL_SDK_TIMEOUT_MS = 3_500;

async function withSoftTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Builds a complete, live ApprovalPackage for any task (including historical tasks
 * created before v5.1 structured attachments).
 */
export async function buildTaskApprovalPackage(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
): Promise<ApprovalPackage> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const project = db.getProject(task.projectId);
  const evidence = db.listEvidenceForTask(task.id);
  const subtasks = db.listSubtasksForTask(task.id);

  const projectRootPromise =
    !project?.sourcePath && typeof room.sdk.projects.get === "function"
      ? withSoftTimeout(
          room.sdk.projects.get({ projectId: task.projectId }).then((p) => {
            const src =
              p.sources?.find((s) => s.isDefault && typeof s.path === "string") ??
              p.sources?.find((s) => typeof s.path === "string");
            return src?.path ?? null;
          }),
          APPROVAL_SDK_TIMEOUT_MS,
          null,
        )
      : Promise.resolve(project?.sourcePath ?? null);

  const workerReplyPromise =
    task.activeThreadId && typeof room.sdk.threads.output === "function"
      ? withSoftTimeout(
          room.sdk.threads
            .output({ threadId: task.activeThreadId })
            .then((out) => (out?.output ?? "").trim()),
          APPROVAL_SDK_TIMEOUT_MS,
          "",
        )
      : Promise.resolve("");

  const diffSummaryPromise: Promise<ApprovalPackage["diffSummary"]> =
    task.environmentId && typeof room.sdk.environments.diffFiles === "function"
      ? withSoftTimeout(
          room.sdk.environments
            .diffFiles({
              environmentId: task.environmentId,
              target: "uncommitted",
            })
            .then((diff) =>
              "files" in diff && Array.isArray(diff.files)
                ? {
                    fileCount: diff.files.length,
                    additions: diff.files.reduce((acc, f) => acc + (f.additions ?? 0), 0),
                    deletions: diff.files.reduce((acc, f) => acc + (f.deletions ?? 0), 0),
                  }
                : null,
            ),
          APPROVAL_SDK_TIMEOUT_MS,
          null,
        )
      : Promise.resolve(null);

  const worktreeRootPromise =
    task.environmentId && typeof room.sdk.environments?.get === "function"
      ? withSoftTimeout(
          room.sdk.environments
            .get({ environmentId: task.environmentId })
            .then((env) =>
              env && typeof env === "object" && typeof (env as { path?: unknown }).path === "string"
                ? (env as { path: string }).path
                : null,
            ),
          APPROVAL_SDK_TIMEOUT_MS,
          null,
        )
      : Promise.resolve(null);

  const [projectRoot, worktreeRoot, workerReply, diffSummary] = await Promise.all([
    projectRootPromise,
    worktreeRootPromise,
    workerReplyPromise,
    diffSummaryPromise,
  ]);

  const combinedText = [
    workerReply,
    ...evidence.slice(0, 6).map((e) => `${e.summary}\n${e.details}`),
  ]
    .filter(Boolean)
    .join("\n\n");

  const extractedAttachments = extractAttachmentsFromText(combinedText, {
    projectRoot,
    worktreeRoot,
  });
  const resolveRoots = [worktreeRoot, projectRoot].filter(
    (r): r is string => Boolean(r && isSafeAbsoluteLocalPath(r)),
  );
  const explicitAttachments = evidence.flatMap((e) => e.attachments ?? []).map((att) => {
    if (!att.path) return att;
    const rawPath = att.path.trim();
    if (!rawPath) return att;
    if (isSafeAbsoluteLocalPath(rawPath)) {
      const normalizedAbs = /^[A-Za-z]:[\\/]/.test(rawPath)
        ? path.win32.normalize(rawPath.replaceAll("/", "\\"))
        : path.normalize(rawPath);
      return normalizedAbs === att.path ? att : { ...att, path: normalizedAbs };
    }
    const resolved = tryResolveLocalFile(rawPath, resolveRoots);
    if (!resolved) return att;
    return {
      ...att,
      path: resolved.realPath,
      sizeBytes: att.sizeBytes ?? resolved.sizeBytes,
    };
  });
  const attachments = mergeAttachments(explicitAttachments, extractedAttachments);

  const autoNotes = extractHighlightsAndCaveats(
    workerReply || evidence[0]?.details || "",
    task.criticSummary,
  );
  const explicitHighlights = evidence.flatMap((e) => e.highlights ?? []);
  const explicitCaveats = evidence.flatMap((e) => e.caveats ?? []);

  const highlights = [...new Set([...explicitHighlights, ...autoNotes.highlights])].slice(0, 8);
  const caveats = [...new Set([...explicitCaveats, ...autoNotes.caveats])].slice(0, 6);

  const summary =
    task.criticSummary ||
    evidence[0]?.summary ||
    task.targetOutcome ||
    "";

  return {
    taskId: task.id,
    projectId: task.projectId,
    summary: summary.slice(0, 1200),
    criticVerdict: task.criticVerdict,
    criticSummary: task.criticSummary.slice(0, 800),
    highlights,
    caveats,
    attachments,
    workerReplyExcerpt: redactSensitiveText(workerReply).slice(0, 1600),
    diffSummary,
    subtaskCounts: {
      done: subtasks.filter((s) => s.status === "done").length,
      total: subtasks.length,
    },
    evidenceCount: evidence.length,
  };
}
