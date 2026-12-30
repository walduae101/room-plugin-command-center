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

export function formatLessonsForPrompt(
  lessons: readonly ProjectLesson[],
  maxChars = 600,
): string {
  if (lessons.length === 0) return "";
  const lines = lessons.slice(0, 5).map(
    (l) => `- Avoid: ${l.antiPattern.slice(0, 100)} -> Fix: ${l.fixPattern.slice(0, 120)}`,
  );
  const text = `## Project Playbook (Avoid Repeating Past Mistakes)\n${lines.join("\n")}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}
