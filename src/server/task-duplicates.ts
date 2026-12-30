import { normalizeForMatching } from "../shared/owner-gates";
import { normalizeOwnedPath, type TaskItem } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";

const wordsOf = (title: string): string[] => normalizeForMatching(title).match(/[\p{L}\p{N}]+/gu) ?? [];

const filesOf = (paths: readonly string[] | undefined): string =>
  [...new Set((paths ?? []).map(normalizeOwnedPath).filter(Boolean))].sort().join("\n");

/** With exactly the same files, titles that share this part of their words name the same work. */
const SAME_WORK_WORD_SHARE = 0.75;

/** The open task of the project that a new one would repeat: the same title, or the same files and nearly the same title. */
export function findOpenDuplicate(
  db: ExecutiveCenterDb,
  projectId: string,
  wanted: { title: string; ownedPaths?: readonly string[] },
): TaskItem | null {
  const words = wordsOf(wanted.title);
  const files = filesOf(wanted.ownedPaths);
  if (words.length === 0) return null;
  return (
    db.listProjectTasks(projectId).find((task) => {
      if (task.stage === "done") return false;
      const others = wordsOf(task.title);
      if (others.join(" ") === words.join(" ")) return true;
      if (!files || files !== filesOf(task.ownedPaths)) return false;
      const all = new Set([...words, ...others]);
      const shared = [...all].filter((w) => words.includes(w) && others.includes(w)).length;
      return shared / all.size >= SAME_WORK_WORD_SHARE;
    }) ?? null
  );
}
