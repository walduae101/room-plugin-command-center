import { createFakePluginHost as openHost } from "@cloudroom-dev/plugin-sdk/testing";
import { vi } from "vitest";
import { letSettingsCount } from "../src/server/all-projects";
import { ExecutiveCenterDb } from "../src/server/db";
import { applyHumanEscalationChoice } from "../src/server/escalations";
import { buildLiveSnapshot } from "../src/server/live-board";
import { createProjectInFolder } from "../src/server/new-project";
import {
  approveTask,
  delegateTaskToExecutiveGm,
  deleteTaskForOwner,
  dispatchBestOfTwoTournament,
  handOffTask,
  kickAutoSwarmQueue,
  publishSnapshot,
  requestTaskChanges,
  submitDecisionAnswersAndResume,
} from "../src/server/orchestrator";
import { carryOutPageAnswer } from "../src/server/site-publisher";
import { heldKey } from "../src/shared/held-action";

type Host = ReturnType<typeof openHost>;
type Harness = Host["harness"];
type Room = Host["bb"];

const rooms = new WeakMap<Harness, Room>();
const acts = new WeakMap<Room, ReturnType<typeof actsOn>>();

/** The one of the SDK. `byHand` finds the plugin through its harness. */
export function createFakePluginHost(...options: Parameters<typeof openHost>): Host {
  const host = openHost(...options);
  rooms.set(host.harness, host.bb);
  return host;
}

/**
 * What the owner or a manager does to the board of a running plugin, at once: with the functions behind
 * `holdOwnerAction` and the managers' tools, without the time in which he can take a press back.
 */
export function actsOn(room: Room, db: ExecutiveCenterDb) {
  const board = () => ({ snapshot: buildLiveSnapshot(db) });
  const changed = () => ({ snapshot: publishSnapshot(room, db) });
  type Answers = Parameters<typeof submitDecisionAnswersAndResume>[2];
  const answer = async (answers: Answers) => {
    try {
      return { ...(await submitDecisionAnswersAndResume(room, db, answers)), ...board() };
    } finally {
      void carryOutPageAnswer(room, db);
    }
  };

  return {
    createTask: async (task: Parameters<ExecutiveCenterDb["createTask"]>[0]) => {
      const made = db.createTask(task);
      publishSnapshot(room, db);
      const supervised = db.getProject(made.projectId)?.autonomyMode === "supervised";
      // Where he is asked before every task, he starts this one himself.
      if (supervised && made.useSwarm) db.updateTaskStartState(made.id, { ownerStarted: true });
      if (made.ownerKind === "agent" && (made.useSwarm || !supervised)) await kickAutoSwarmQueue(room, db, made.projectId);
      return board();
    },
    createSubtask: async (step: Parameters<ExecutiveCenterDb["createSubtask"]>[0]) => {
      db.createSubtask(step);
      return changed();
    },
    deleteTask: async ({ id }: { id: string }) => {
      await deleteTaskForOwner(room, db, id);
      return board();
    },
    approveTask: async ({ taskId, note }: { taskId: string; note?: string }) => {
      await approveTask(room, db, taskId, note);
      return board();
    },
    requestTaskChanges: async ({ taskId, feedback }: { taskId: string; feedback: string }) => {
      await requestTaskChanges(room, db, taskId, feedback, { actor: "owner" });
      return board();
    },
    handOffTask: async ({ taskId }: { taskId: string }) => {
      await handOffTask(room, db, taskId);
      return board();
    },
    delegateTaskToGm: async ({ taskId, note }: { taskId: string; note?: string }) => {
      await delegateTaskToExecutiveGm(room, db, taskId, note);
      return board();
    },
    triggerBestOfTwo: async ({ taskId }: { taskId: string }) => {
      await dispatchBestOfTwoTournament(room, db, taskId);
      return changed();
    },
    setTaskDependencies: ({ taskId, dependsOn }: { taskId: string; dependsOn: string[] }) => {
      db.setTaskDependencies(taskId, dependsOn);
      return changed();
    },
    askDecision: async (question: Parameters<ExecutiveCenterDb["askDecision"]>[0]) => {
      db.askDecision(question);
      return changed();
    },
    submitDecisionAnswers: ({ answers }: { answers: Answers }) => answer(answers),
    answerDecision: ({ id, choice }: { id: string; choice: string }) => answer([{ id, selectedChoices: [choice] }]),
    applyEscalationChoice: async (choice: Parameters<typeof applyHumanEscalationChoice>[2]) => {
      await applyHumanEscalationChoice(room, db, choice);
      return board();
    },
    createProject: async (input: Parameters<typeof createProjectInFolder>[2]) => ({
      ...(await createProjectInFolder(room, db, input, () => false)),
      ...changed(),
    }),
  };
}

/**
 * Skips the time in which he can take back what he has just allowed the team, and waits until the work goes on.
 * With the room of a plugin, or with its harness where this file has started it.
 */
export async function letCount(host: Room | Harness): Promise<void> {
  const room = rooms.get(host as Harness) ?? (host as Room);
  const table = room.storage.database() as unknown as { exec(sql: string): unknown };
  table.exec("UPDATE coming_settings SET due_at = 0");
  await letSettingsCount(room, new ExecutiveCenterDb(table as never), () => false);
}

/** `actsOn` for a plugin that was started with `createFakePluginHost` of this file. */
export function byHand(harness: Harness): ReturnType<typeof actsOn> {
  const room = rooms.get(harness);
  if (!room) throw new Error("Start the plugin with createFakePluginHost of tests/by-hand.ts.");
  const known = acts.get(room) ?? actsOn(room, new ExecutiveCenterDb(room.storage.database() as never));
  acts.set(room, known);
  return known;
}

/**
 * The owner's press on "Done" at the card of a takeover, with a note for the agent. It goes the whole way, only the
 * time in which he can take it back is skipped. Throws when his card would say that it did not work.
 */
export async function handBack(harness: Harness, takeoverId: string, note?: string): Promise<void> {
  const { callRpc } = harness.behavior;
  const table = rooms.get(harness)!.storage.database() as unknown as {
    open: boolean;
    prepare(sql: string): { get(key: string): unknown; run(key: string): unknown };
  };
  const key = heldKey.handBack(takeoverId);
  await callRpc("holdOwnerAction", { kind: "hand_back", id: takeoverId, ...(note === undefined ? {} : { note }) });
  table.prepare("UPDATE held_actions SET due_at = 0 WHERE key = ?").run(key);
  await callRpc("repeatOwnerAction", { key });
  let hasBegun = false;
  const left = await vi.waitFor(
    () => {
      if (!table.open) return { error: "The plugin was stopped in the middle.", runningAt: null };
      const row = table.prepare("SELECT error, running_at AS runningAt FROM held_actions WHERE key = ?").get(key) as
        | { error: string | null; runningAt: number | null }
        | undefined;
      if (row && !row.error && (row.runningAt || !hasBegun)) {
        hasBegun ||= Boolean(row.runningAt);
        throw new Error("The hand-back is still under way.");
      }
      return row;
    },
    { timeout: 10_000, interval: 5 },
  );
  if (left) throw new Error(left.error ?? "The plugin was started again in the middle.");
}
