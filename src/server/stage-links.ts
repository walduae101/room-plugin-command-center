import { projectStages } from "../shared/finish";
import type { BoardSnapshot } from "../shared/model";
import type { ExecutiveCenterDb } from "./db";

const MOST_NAMED = 8;
type Plan = Pick<BoardSnapshot, "tasks" | "milestones">;

export const nameWork = (task: { id: string; title: string }) => `[${task.id}] ${task.title.slice(0, 120)}`;

/** The first pieces of work by name, one in a line, and how many more there are. */
export const listWork = (tasks: ReadonlyArray<{ id: string; title: string }>): string[] => [
  ...tasks.slice(0, MOST_NAMED).map((t) => `- ${nameWork(t)}`),
  ...(tasks.length > MOST_NAMED ? [`- and ${tasks.length - MOST_NAMED} more`] : []),
];

const stagesOf = (plan: Plan, projectId: string) =>
  plan.milestones.filter((m) => m.projectId === projectId).sort((a, b) => a.orderIndex - b.orderIndex || a.createdAt - b.createdAt);

/** Open work without a stage is missing where the owner reads how far the project is. Empty when there is none. */
export function formatWorkWithoutStage(plan: Plan, projectId: string): string {
  const loose = projectStages(plan, projectId)?.loose ?? [];
  if (loose.length === 0) return "";
  return [
    "Open tasks without a stage. The owner reads by the stages how far this project is, so put each into the one it belongs to: hq_replan_project_scope, updateTasks, its taskId with milestoneId.",
    ...listWork(loose),
    `Stages: ${stagesOf(plan, projectId).map((m) => `[${m.id}] ${m.title.slice(0, 80)}`).join("; ")}`,
  ].join("\n");
}

/** Said with a new task that has no stage although its project has some. */
export function missingStageNote(db: ExecutiveCenterDb, projectId: string, taskIds: readonly string[]): { stageNote: string } | null {
  const made = new Set(taskIds);
  const plan = db.getSnapshot();
  const loose = projectStages(plan, projectId)?.loose.filter((t) => made.has(t.id)) ?? [];
  if (loose.length === 0) return null;
  return {
    stageNote: `Without a stage: ${loose.map((t) => t.id).join(", ")}. The owner reads the progress by stages. Put each into one with hq_replan_project_scope, updateTasks, milestoneId: ${stagesOf(plan, projectId)
      .map((m) => `[${m.id}] ${m.title.slice(0, 80)}`)
      .join("; ")}`,
  };
}

/** Why a task cannot be put into this stage. Null when it can. */
export const refusedStage = (db: ExecutiveCenterDb, projectId: string, milestoneId: string | null): string | null =>
  milestoneId === null || db.getSnapshot().milestones.some((m) => m.id === milestoneId && m.projectId === projectId)
    ? null
    : `milestoneId not changed: this project has no stage ${milestoneId}`;
