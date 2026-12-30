import fs from "node:fs";
import path from "node:path";
import type {
  ApprovalPackage,
  EvidenceAttachment,
  EvidenceAttachmentKind,
} from "../shared/ui-model";
import { cutAtWord } from "../shared/cut-text";
import { AGENT_LIMITS, SHOWN } from "../shared/field-limits";
import { HOLDS_APPROVAL_RE } from "../shared/governance-policy";
import type { ExecutiveCenterDb } from "./db";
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
  /\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a|flac|apk|aab|zip|7z|tar\.gz|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt)$/i;

// The search holds up every chat and page. So in each pattern a part that repeats cannot run over the start of the next
// match, or it has a length: "[[[[…" or "[a](<[a](<…" is read once and not again from every sign.
const MD_IMAGE_RE = /!\[([^[\]]*)\]\((?:<([^<>]{1,1000})>|([^)\s]{1,1000}))\)/g;
const MD_LINK_RE = /(?<!!)\[([^[\]]+)\]\((?:<([^<>]{1,1000})>|([^)\s]{1,1000}))\)/g;
const ABS_WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'`<>()[\]{}|,;:]+?\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a|flac|apk|aab|zip|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt)/gi;
const ABS_POSIX_PATH_RE = /\/(?:Users|home|tmp|var|private|opt|srv|mnt)\/[^\s"'`<>()[\]{}|,;]{1,800}?\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a|flac|apk|aab|zip|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt)/gi;
const REL_CONTEXT_DIR_RE = /(?:^|[\s(`])((?:\.?[A-Za-z0-9_-]+[\\/])+(?:[A-Za-z0-9._-]+[\\/])+)/g;
const REL_FILE_RE = /(?:^|[\s(`"'،,:])([A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)*\.(?:png|jpe?g|webp|gif|svg|ico|avif|bmp|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a|flac|apk|aab|zip|exe|msi|html|pdf|md|markdown|json|jsonl|log|patch|diff|csv|txt))(?=$|[\s)`"',.;:،])/gi;

const CAVEAT_RE =
  /\b(HOLD|warning|caveat|not tested|simulation only|mock|untested|limitation|blocked|disabled)\b|تحذير|محاكاة|دون أجهزة فعلية|لم يُختبر|غير مكتمل|معطّل|معطلة|توقف|موقوف/i;

/** So many different names are looked up on the disk, each in up to 14 folders. */
const MOST_LOOKUPS = 100;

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
  const lookedUp = new Set<string>();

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

    if (lookedUp.has(target) || lookedUp.size >= MOST_LOOKUPS) return;
    lookedUp.add(target);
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

/** The end of its own address is no name that somebody gave it. */
function isNamed({ label, path: file, url }: EvidenceAttachment): boolean {
  const plain = (text: string) => `/${text.trim().replaceAll("\\", "/").toLowerCase()}`;
  return !plain(file ?? url ?? "").endsWith(plain(label));
}

/** Every file once, with the words of the newest report that has some for it: that one comes first. */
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
        const prev = seen.get(key)!;
        const words = isNamed(prev)
          ? {}
          : { label: isNamed(att) ? att.label : prev.label, caption: prev.caption || att.caption };
        seen.set(key, {
          ...prev,
          ...words,
          sizeBytes: prev.sizeBytes ?? att.sizeBytes,
          mimeType: prev.mimeType ?? att.mimeType,
        });
      }
      if (seen.size >= 24) return Array.from(seen.values());
    }
  }
  return Array.from(seen.values());
}

/** With more words than this a line about a failure tells of a run before the repair as often as of the work itself. */
const MOST_WORDS_OF_A_VERDICT = 8;

/**
 * One clause that begins with the failure, or with what failed and its article. A failure behind other words may be
 * denied or repaired by them ("Fixed the 3 failing tests"): the reviewer reads such a line, it stops nobody.
 */
const VERDICT_RE = new RegExp(
  `^[^\\p{L}\\p{N}]*(?:\\d+[.)]\\s*\\**)?(?:(?:the\\s+|ال)\\S+\\s+)?(?:${HOLDS_APPROVAL_RE.source})(?:[^,،;؛:.!?؟]|[:.](?=\\S))*[^\\p{L}\\p{N}]*$`,
  "iu",
);

/** A line that warns, or that says nothing else than what keeps the work from being approved. */
const isCaveat = (text: string) =>
  CAVEAT_RE.test(text) || (VERDICT_RE.test(text) && text.replace(/^[-*•\s]+/, "").split(/\s+/).length <= MOST_WORDS_OF_A_VERDICT);

/** Of a long line the caveat is every sentence that says so or that keeps work from being approved, wherever it stands. */
function caveatsIn(line: string): string[] {
  if (line.length <= 260) return [line];
  const sentences = line
    .split(/(?<=[.!?؟;؛])\s+/)
    .filter((sentence) => CAVEAT_RE.test(sentence) || HOLDS_APPROVAL_RE.test(sentence));
  return (sentences.length > 0 ? sentences : [line]).map((sentence) => {
    if (sentence.length <= AGENT_LIMITS.caveat) return sentence;
    // Without any end of a sentence it is what stands around the word.
    const [failure, word] = [HOLDS_APPROVAL_RE, CAVEAT_RE].map((said) => sentence.search(said));
    const start = (failure! < 0 ? word! : failure!) - AGENT_LIMITS.caveat / 2;
    return cutAtWord(start > 0 ? `…${sentence.slice(start).replace(/^\S*/, "")}` : sentence, AGENT_LIMITS.caveat);
  });
}

/** Every caveat once, first what keeps work from being approved: what has no room is one of the milder notes. */
export function worstFirst(...groups: ReadonlyArray<readonly string[]>): string[] {
  const all = [...new Set(groups.flat())];
  return [true, false].flatMap((fails) => all.filter((text) => HOLDS_APPROVAL_RE.test(text) === fails));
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
    const line = raw
      .replace(/^\s*[-*•]\s*/, "")
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    for (const clean of caveatsIn(line)) {
      if (clean.length < 8 || seenC.has(clean)) continue;
      seenC.add(clean);
      caveats.push(clean);
    }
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
    if (isCaveat(trimmed)) {
      pushCaveat(trimmed);
      continue;
    }
    if (/^[-*•]\s+/.test(trimmed) && highlights.length < 6) {
      pushHighlight(trimmed);
    }
  }

  // If no bullets were present, lift up to 3 concise factual sentences from details.
  if (highlights.length === 0 && text.trim()) {
    const sentences = text
      .replace(/\[[^[\]]+\]\([^)]{1,1000}\)/g, "")
      .split(/(?<=[.!؟])\s+|\n+/)
      .map((s) => s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim())
      .filter((s) => s.length >= 16 && s.length <= 220);
    for (const s of sentences) {
      if (isCaveat(s)) {
        pushCaveat(s);
      } else if (highlights.length < 4) {
        pushHighlight(s);
      }
    }
  }

  return { highlights, caveats };
}

/**
 * What a piece of work has to show, also when it is older than the reports with files of their own. It comes
 * from the board alone: he waits for it with the details open, and Cloudroom may take seconds to answer.
 */
export function buildTaskApprovalPackage(db: ExecutiveCenterDb, taskId: string): ApprovalPackage {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const projectRoot = db.getProject(task.projectId)?.sourcePath ?? null;
  const evidence = db.listEvidenceForTask(task.id);
  const subtasks = db.listSubtasksForTask(task.id);

  const combinedText = evidence
    .slice(0, 6)
    .map((e) => `${e.summary}\n${e.details}`)
    .join("\n\n");

  const extractedAttachments = extractAttachmentsFromText(combinedText, { projectRoot });
  const resolveRoots = projectRoot && isSafeAbsoluteLocalPath(projectRoot) ? [projectRoot] : [];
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

  // What an agent wrote itself. A request for changes says what is missing, not what was done.
  const [report] = db.getSubmission(task.id).reports;
  const autoNotes = extractHighlightsAndCaveats(report?.details ?? "", task.criticSummary);
  const explicitHighlights = evidence.flatMap((e) => e.highlights ?? []);
  const explicitCaveats = evidence.flatMap((e) => e.caveats ?? []);

  const highlights = [...new Set([...explicitHighlights, ...autoNotes.highlights])].slice(0, 8);
  const caveats = worstFirst(explicitCaveats, autoNotes.caveats).slice(0, AGENT_LIMITS.caveats);

  const summary =
    task.criticSummary ||
    cutAtWord(evidence[0]?.summary ?? "", SHOWN.summary) ||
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
    subtaskCounts: {
      done: subtasks.filter((s) => s.status === "done").length,
      total: subtasks.length,
    },
    evidenceCount: evidence.length,
  };
}
