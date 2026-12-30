import { computeProjectProgress, type BoardSnapshot } from "../shared/ui-model";
import { arabic } from "../shared/arabic";

/** What he could ask the Executive GM right now, the most useful first. A press sends the words he sees. */
export function questionsNow(board: BoardSnapshot, waiting: number, ar: boolean): string[] {
  const shown = board.projects.filter((p) => !p.hidden);
  const withWork = shown
    .map((project) => ({ project, ...computeProjectProgress(project.projectId, board.tasks, board.subtasks) }))
    .filter((p) => p.totalTasks > 0);
  const nearest = withWork
    .filter((p) => p.doneTasks < p.totalTasks && !p.project.pausedByOwner)
    .sort((a, b) => b.verifiedPct - a.verifiedPct)[0]?.project;
  const finished = withWork.find((p) => p.doneTasks === p.totalTasks)?.project;
  const questions = [
    waiting > 0 && (ar ? arabic`اشرح لي ما ينتظر قراري، وبماذا تنصح` : "Explain what waits for my decision, and what you advise"),
    nearest && (ar ? arabic`ما الذي ينقص ${nearest.name} ليكتمل؟` : `What does ${nearest.name} still need to be complete?`),
    withWork.length > 0 && (ar ? arabic`ماذا أنجز الفريق اليوم؟` : "What did the team finish today?"),
    finished && (ar ? arabic`اكتمل ${finished.name}. ماذا نضيف إليه؟` : `${finished.name} is complete. What do we add to it?`),
    shown.some((p) => !p.ultimateGoal?.trim()) && (ar ? arabic`أي مشروع نبدأ بعد هذا؟` : "Which project do we start next?"),
  ];
  return questions.filter((q): q is string => Boolean(q));
}
