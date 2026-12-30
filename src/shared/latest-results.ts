import type { BoardSnapshot, TaskStage } from "./ui-model";

/** A task with the newest picture that its agent handed in. */
export type LatestResult = {
  taskId: string;
  projectId: string;
  title: string;
  stage: TaskStage;
  /** Its newest pictures. The first can be gone: agents clear their build folders. */
  images: string[];
  /** What the agent wrote under the picture. */
  caption: string;
  at: number;
};

const IMAGES_KEPT = 6;

/** The newest pictures of real work, one per task, newest first. Projects the owner hid are left out. */
export function latestResults(
  board: Pick<BoardSnapshot, "projects" | "tasks" | "evidence">,
  { projectId, limit, finishedOnly = false }: { projectId?: string | null; limit: number; finishedOnly?: boolean },
): LatestResult[] {
  const shown = new Set(
    board.projects.filter((p) => (projectId ? p.projectId === projectId : !p.hidden)).map((p) => p.projectId),
  );
  const tasks = new Map(board.tasks.map((t) => [t.id, t]));
  const results = new Map<string, LatestResult>();
  for (const proof of [...board.evidence].sort((a, b) => b.createdAt - a.createdAt)) {
    const images = (proof.attachments ?? []).filter((a) => a.kind === "image" && a.path);
    const task = tasks.get(proof.taskId);
    if (images.length === 0 || !task || !shown.has(task.projectId)) continue;
    if (finishedOnly && task.stage !== "done") continue;
    const known = results.get(task.id);
    if (known) {
      known.images.push(...images.slice(0, IMAGES_KEPT - known.images.length).map((a) => a.path!));
      continue;
    }
    results.set(task.id, {
      taskId: task.id,
      projectId: task.projectId,
      title: task.title,
      stage: task.stage,
      images: images.slice(0, IMAGES_KEPT).map((a) => a.path!),
      caption: images[0]!.caption || images[0]!.label || "",
      at: proof.createdAt,
    });
  }
  return [...results.values()].slice(0, limit);
}
