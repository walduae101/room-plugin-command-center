import fs from "node:fs";
import { isPathWithinPolicy, isSensitiveLocalFile } from "./evidence-media";
import { redactSensitiveText } from "./redaction";

/** A small text file of a project, without secrets. Empty when it is missing, too large, a link or outside the folder. */
export function readSafeText(filePath: string, allowedRoot?: string | null): string {
  if (!filePath || isSensitiveLocalFile(filePath)) return "";
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return "";
    const realFile = fs.realpathSync(filePath);
    if (isSensitiveLocalFile(realFile)) return "";
    if (allowedRoot) {
      const realRoot = fs.realpathSync(allowedRoot);
      if (!isPathWithinPolicy(realFile, { allowedRoots: [realRoot] })) return "";
    }
    if (lst.size === 0 || lst.size > 512 * 1024) return "";
    return redactSensitiveText(fs.readFileSync(realFile, "utf8")).trim();
  } catch {
    return "";
  }
}
