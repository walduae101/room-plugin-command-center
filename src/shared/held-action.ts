/** How long the owner can take back what he pressed. Nothing reaches the team before that. */
export const UNDO_MS = 8_000;
/** So long the server waits with it: the page counts those seconds from the moment the answer arrives. */
export const HOLD_MS = UNDO_MS + 1_000;

export const HELD_ACTION_KINDS = [
  "answer",
  "solution",
  "approve",
  "changes",
  "done",
  "step_done",
  "hand_over",
  "to_manager",
  "hand_back",
  "delete_task",
  "new_project",
  "give_order",
] as const;
export type HeldActionKind = (typeof HELD_ACTION_KINDS)[number];

export const HELD_ACTION_STATES = ["held", "running", "failed"] as const;

/** Something the owner pressed, from the click until it is carried out. */
export type HeldAction = {
  /** The matter it settles: the key of its card in the owner's queue. One matter has one row. */
  key: string;
  kind: HeldActionKind;
  /** `held`: he can take it back. `failed`: it did not work, and the matter waits for him again. */
  state: (typeof HELD_ACTION_STATES)[number];
  projectId: string | null;
  /** What he chose, or the name of the work. */
  label: string;
  error: string | null;
  createdAt: number;
  /** What he wrote for a new project, word for word: any window or device can give it back to him. */
  text?: string;
  /** Only when he chose them himself. */
  name?: string;
  parentFolder?: string;
};

/** The key of the row for work that is not a card of its own. */
export const heldKey = {
  answer: (id: string) => `decision_${id}`,
  solution: (id: string) => `escalation_${id}`,
  review: (taskId: string) => `review_${taskId}`,
  ownStep: (taskId: string) => `own_step_${taskId}`,
  step: (subtaskId: string) => `step_${subtaskId}`,
  handBack: (sessionId: string) => `takeover_${sessionId}`,
  task: (taskId: string) => `task_${taskId}`,
  order: (orderId: string) => `order_${orderId}`,
} as const;

/** A matter he does not want to see before `until`. Whatever waits for it goes on waiting. */
export type PostponedMatter = {
  /** The key of its card in the owner's queue. */
  key: string;
  since: number;
  until: number;
};
