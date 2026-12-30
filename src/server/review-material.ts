import os from "node:os";
import path from "node:path";
import type { EvidenceItem } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import {
  buildEvidenceTextResponse,
  extractFileExtension,
  isSensitiveLocalFile,
  TEXT_REPORT_EXTENSIONS,
} from "./evidence-media";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";

const FILES_READ = 6;
const FILE_START = 300;
const FILE_END = 1_200;
/** What ran and how it ended says more about a claim than a text that the worker wrote about it. */
const RECORDS = new Set(["log", "txt", "patch", "diff", "jsonl"]);

/** The start and the end of a file: results stand at the end of a record. */
function shorten(text: string): string {
  const clean = text.trim();
  if (clean.length <= FILE_START + FILE_END) return clean;
  return `${clean.slice(0, FILE_START)}\n[... ${clean.length - FILE_START - FILE_END} characters left out ...]\n${clean.slice(-FILE_END)}`;
}

/**
 * The text files that a worker attached, for the reviewer. By their names alone nobody can tell what they prove, so the
 * same work came back again and again with the wish to attach what was attached already.
 */
export async function readAttachedTexts(db: ExecutiveCenterDb, evidence: readonly EvidenceItem[]): Promise<string> {
  const files = new Map<string, string>();
  for (const { path: file, label } of evidence.flatMap((e) => e.attachments)) {
    if (!file || files.has(file) || isSensitiveLocalFile(file)) continue;
    if (TEXT_REPORT_EXTENSIONS.has(extractFileExtension(file))) files.set(file, label);
  }
  const rank = (file: string) => (RECORDS.has(extractFileExtension(file)) ? 0 : 1);
  const chosen = [...files].sort(([a], [b]) => rank(a) - rank(b)).slice(0, FILES_READ);
  const dbFile = db.getDbFilePath();
  const evidenceCacheRoot = path.join(
    dbFile && dbFile !== ":memory:" ? path.dirname(path.resolve(dbFile)) : os.tmpdir(),
    "evidence-cache",
  );
  const texts = await Promise.all(
    chosen.map(async ([file, label]) => {
      try {
        const res = await buildEvidenceTextResponse(file, { allowedExactFiles: [file], evidenceCacheRoot });
        const body = (await res.json()) as { ok: boolean; text?: string };
        const text = body.ok ? shorten(redactSensitiveText(body.text ?? "")) : "";
        return wrapUntrustedData("attached_file", `${label || path.basename(file)}\n${text || "[could not be read]"}`, 1_900);
      } catch {
        return wrapUntrustedData("attached_file", `${label || path.basename(file)}\n[could not be read]`, 400);
      }
    }),
  );
  const more = files.size - chosen.length;
  if (more > 0) texts.push(`${more} more attached text files are kept with the report and are not shown here.`);
  return texts.join("\n");
}
