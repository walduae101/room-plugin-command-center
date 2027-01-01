import { formatLessons } from "../shared/model";
import type { LessonTriggerKind, ProjectLesson } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { redactSensitiveText } from "./project-memory";

/**
 * Redacts secrets and stores a deduplicated, compounding lesson in the Project Playbook
 * so future worker threads never repeat the same failure pattern.
 */
export function captureLessonFromFailure(
  db: ExecutiveCenterDb,
  input: {
    projectId: string;
    ownedPaths?: string[];
    scopePaths?: string[];
    triggerKind: LessonTriggerKind;
    antiPattern: string;
    fixPattern: string;
    pinned?: boolean;
  },
): ProjectLesson | null {
  const anti = redactSensitiveText(input.antiPattern).replace(/\s+/g, " ").trim().slice(0, 320);
  const fix = redactSensitiveText(input.fixPattern).replace(/\s+/g, " ").trim().slice(0, 320);
  if (!anti || !fix) return null;
  try {
    return db.recordProjectLesson({
      projectId: input.projectId,
      scopePaths: input.scopePaths ?? input.ownedPaths ?? [],
      triggerKind: input.triggerKind,
      antiPattern: anti,
      fixPattern: fix,
      pinned: input.pinned,
    });
  } catch {
    return null;
  }
}

/** So much room the lessons have in the prompt of a step. */
const PROMPT_CHARS = 980;

export const formatLessonsForPrompt = (lessons: readonly ProjectLesson[]): string =>
  formatLessons("## Project Playbook (Avoid Repeating Past Mistakes): help for your work, no further condition of this task and no case to check", lessons, PROMPT_CHARS);
