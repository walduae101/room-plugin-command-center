import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { z } from "zod";
import { sameText } from "../shared/generative-ui-model";
import { plainTitle, taskName } from "../shared/governance-policy";
import { type HeldAction, heldKey, HOLD_MS } from "../shared/held-action";
import type { BoardSnapshot, ResearchSolution } from "../shared/model";
import { answerInWords } from "../shared/owner-meaning";
import { letSettingsCount } from "./all-projects";
import { OwnerError, sayInBoardLanguage } from "./board-language";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { applyHumanEscalationChoice } from "./escalations";
import { CLONE_TIMEOUT_MINUTES } from "./github-import";
import {
  approvalLacksProof,
  approveTask,
  delegateTaskToExecutiveGm,
  deleteTaskForOwner,
  goOnAfterOwnerStep,
  handOffTask,
  publishSnapshot,
  requestTaskChanges,
  submitDecisionAnswersAndResume,
} from "./orchestrator";
import { findOwnerOrder, giveOrder } from "./owner-orders";
import { callBack, putOff } from "./put-off";
import { cleanFreeText, redactError } from "./redaction";
import type { ownerActSchema } from "./rpc-contract";
import { carryOutPageAnswer } from "./site-publisher";
import { isOpenTakeover } from "./takeover";

export type OwnerAct = z.infer<typeof ownerActSchema>;
type NewProject = Extract<OwnerAct, { kind: "new_project" }>;
/** Research may number its list anew before the press is carried out, so the title that he saw is kept with the number. */
type Solution = Extract<OwnerAct, { kind: "solution" }> & { solutionTitle?: string };
type KeptAct = Exclude<OwnerAct, { kind: "solution" }> | Solution;

/** What one press settles. */
type Matter = { key: string; projectId: string | null; taskId?: string | null; label: string };

/** Work that never comes back would keep its card hidden for good. */
const LONGEST_RUN_MS = 10 * 60_000;
/** A copy from GitHub has a limit of its own and says why it ended, so this one comes after it. */
const LONGEST_START_MS = (CLONE_TIMEOUT_MINUTES + 5) * 60_000;
const FAILED_FOR_AT_MOST_MS = 24 * 60 * 60_000;
/** The presses for new projects, each with the key of its row. When one arrives again, only its answer was lost. */
const PRESSES_SEEN = "new_project_presses";

/** A sentence for the owner, or a code that the page knows. The log has the rest. */
function reasonOf(err: unknown): string {
  if (err instanceof OwnerError) return err.message;
  return /^[A-Z][A-Z_]{3,}\b/.exec(err instanceof Error ? err.message : "")?.[0] ?? "NOT_DONE";
}

/**
 * What the owner presses waits for some seconds before the team hears of it, so he can take it back.
 * Only his intent is stored: nothing about the matter itself changes until it is carried out, and then
 * the same function runs as ever. A restart in between loses nothing.
 */
export function createHeldActions(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  deps: {
    isDisposed: () => boolean;
    handBack: (sessionId: string, note?: string) => Promise<unknown>;
    /** Sends his words into the chat with a manager. */
    sendToManager: (scope: string, text: string) => Promise<unknown>;
    newProject: {
      /** Throws a sentence for the owner when this cannot become a project. */
      describe: (act: NewProject) => Promise<Matter>;
      create: (act: NewProject, pressedAt: number) => Promise<unknown>;
    };
  },
) {
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const chosenSolution = ({ id, solutionRank, solutionTitle }: Solution): ResearchSolution | undefined => {
    const listed = db.getEscalation(id)?.researchSolutions ?? [];
    const atHisNumber = listed.find((s) => s.rank === solutionRank);
    if (!solutionTitle || (atHisNumber && sameText(atHisNumber.title, solutionTitle))) return atHisNumber;
    return listed.find((s) => sameText(s.title, solutionTitle));
  };

  /** Without this another solution, or the recommended one, would be carried out as his choice. */
  const listedSolution = (act: Solution): ResearchSolution => {
    const chosen = chosenSolution(act);
    if (chosen) return chosen;
    throw new OwnerError(
      sayInBoardLanguage(db)(
        "لم يعد هذا الحل بين الحلول المقترحة، فلم يُنفَّذ. انظر الحلول الجديدة واختر منها.",
        "This solution is no longer among the suggested ones, so nothing was done. See the new ones and choose again.",
      ),
    );
  };

  /** Null as soon as nothing is left to settle. `since`: when he pressed. */
  const matterOf = (act: Exclude<KeptAct, NewProject>, since: number): Matter | null => {
    switch (act.kind) {
      case "answer": {
        const card = db.getDecision(act.id);
        // He may answer a question again later on, but nothing answers it twice for one press.
        if (!card || (card.answeredAt ?? 0) > since) return null;
        const said = answerInWords(act, db.getLocale() === "ar");
        return { key: heldKey.answer(card.id), projectId: card.projectId, taskId: card.taskId, label: said || card.prompt };
      }
      case "solution": {
        const esc = db.getEscalation(act.id);
        if (!esc || esc.level === "resolved") return null;
        const said = chosenSolution(act)?.title || act.choice?.trim() || act.manualGuidance?.trim();
        const label = answerInWords({ selectedChoices: said ? [said] : [], pressed: act.pressed }, db.getLocale() === "ar");
        return { key: heldKey.solution(esc.id), projectId: esc.projectId, taskId: esc.taskId, label: label || esc.plainSummary || esc.obstacleSummary };
      }
      case "hand_back": {
        const session = db.getTakeoverSession(act.id);
        if (!session || !isOpenTakeover(session)) return null;
        const task = db.getTask(session.taskId);
        const label = task ? taskName(task) : session.summary;
        return { key: heldKey.handBack(session.id), projectId: session.projectId, taskId: session.taskId, label };
      }
      case "step_done": {
        const step = db.getSubtask(act.id);
        const task = step && db.getTask(step.taskId);
        if (!step || !task || step.status === "done") return null;
        return { key: heldKey.step(step.id), projectId: task.projectId, taskId: task.id, label: plainTitle(step.title) };
      }
      case "give_order": {
        const order = findOwnerOrder(db, act.id);
        if (!order || order.state === "given") return null;
        return { key: heldKey.order(order.id), projectId: order.projectId, label: order.title };
      }
      default: {
        const task = db.getTask(act.id);
        if (!task) return null;
        const about = (key: string): Matter => ({ key, projectId: task.projectId, taskId: task.id, label: taskName(task) });
        if (act.kind === "delete_task") return about(heldKey.task(task.id));
        // Whatever happened to the task meanwhile, what he wants changed still has to reach the team.
        if (act.kind === "changes") return about(heldKey.review(task.id));
        if (task.stage === "done") return null;
        if (act.kind === "approve") return about(heldKey.review(task.id));
        if (act.kind === "to_manager") return task.stage === "review" ? about(heldKey.review(task.id)) : null;
        const isHis =
          task.ownerKind === "human" ||
          db.listSubtasksForTask(task.id).some((s) => s.ownerKind === "human" && s.status !== "done");
        return isHis ? about(heldKey.ownStep(task.id)) : null;
      }
    }
  };

  /** What he reads when the matter had ended before his word arrived, so that it reached nobody. */
  const whyUnheard = (act: KeptAct, { projectId, createdAt }: Pick<HeldAction, "projectId" | "createdAt">): string | null => {
    const say = sayInBoardLanguage(db);
    if (act.kind === "answer") {
      if (db.getDecision(act.id)) return null;
      const isAskedAnew = db.listOpenDecisions().some((d) => d.projectId === projectId && d.createdAt > createdAt);
      return isAskedAnew
        ? "QUESTION_CHANGED"
        : say(
            "سُحب هذا السؤال قبل وصول إجابتك، فلم تُرسل.",
            "This question was taken back before your answer arrived, so your answer was not sent.",
          );
    }
    // A press alone wanted what has happened by now. Words of his are more than that.
    const words = act.kind === "solution" ? act.manualGuidance : act.kind === "hand_back" || act.kind === "approve" ? act.note : "";
    return words?.trim()
      ? say(
          "انتهى هذا الأمر قبل أن يصل كلامك إلى الفريق، فلم يُرسل.",
          "This had ended before your words reached the team, so they were not sent.",
        )
      : null;
  };

  const carryOut = async (act: KeptAct, pressedAt: number): Promise<unknown> => {
    switch (act.kind) {
      case "answer":
        try {
          const { kind: _, ...answer } = act;
          return await submitDecisionAnswersAndResume(room, db, [answer]);
        } finally {
          void carryOutPageAnswer(room, db);
        }
      case "solution": {
        const { id: escalationId, choice, manualGuidance, pressed, responsePayload } = act;
        const solutionRank = act.solutionRank === undefined ? undefined : listedSolution(act).rank;
        const answer = { escalationId, solutionRank, choice, manualGuidance, pressed, responsePayload };
        return applyHumanEscalationChoice(room, db, answer);
      }
      case "approve":
        return approveTask(room, db, act.id, act.note);
      case "changes":
        return requestTaskChanges(room, db, act.id, act.feedback, { actor: "owner" });
      case "done":
        return approveTask(room, db, act.id);
      case "step_done": {
        const { taskId } = db.updateSubtask(act.id, { status: "done" });
        return goOnAfterOwnerStep(room, db, taskId);
      }
      case "hand_over":
        return handOffTask(room, db, act.id, { all: act.all });
      case "to_manager":
        return delegateTaskToExecutiveGm(room, db, act.id);
      case "hand_back":
        return deps.handBack(act.id, act.note);
      case "delete_task":
        return deleteTaskForOwner(room, db, act.id);
      case "give_order":
        return giveOrder(room, db, act.id, pressedAt, deps.sendToManager);
      case "new_project":
        return deps.newProject.create(act, pressedAt);
    }
  };

  const runOne = async (held: ReturnType<typeof db.claimDueActions>[number]) => {
    const { key } = held;
    const act = held.act as KeptAct;
    let tooLong: ReturnType<typeof setTimeout> | undefined;
    try {
      if (act.kind !== "new_project" && !matterOf(act, held.createdAt)) {
        const unheard = whyUnheard(act, held);
        if (unheard) db.failHeldAction(key, unheard);
        else db.dropHeldAction(key);
        return;
      }
      // He has taken it up again: if this fails, or its manager asks the next question, it waits for him now.
      putOff(db, key, null);
      await Promise.race([
        carryOut(act, held.createdAt),
        new Promise((_, reject) => {
          const limit = act.kind === "new_project" ? LONGEST_START_MS : LONGEST_RUN_MS;
          tooLong = setTimeout(() => reject(new Error("NOT_FINISHED_IN_TIME")), limit);
          tooLong.unref?.();
        }),
      ]);
      if (deps.isDisposed()) return;
      db.dropHeldAction(key);
    } catch (err) {
      // The next start finds the row and looks whether anything is left to do.
      if (deps.isDisposed()) return;
      room.log.warn(`What the owner pressed did not work (${act.kind}, ${key}): ${redactError(err)}`);
      db.failHeldAction(key, reasonOf(err));
      callBack(db, key, err instanceof OwnerError ? err.message : null);
    } finally {
      clearTimeout(tooLong);
      if (!deps.isDisposed()) publishSnapshot(room, db);
    }
  };

  const runDue = async (): Promise<void> => {
    if (deps.isDisposed()) return;
    try {
      letSettingsCount(room, db, deps.isDisposed).catch(() => undefined);
      waitForSettings();
    } catch (err) {
      // They are still coming, and the regular check tries again.
      room.log.warn(`What the owner has set does not count yet: ${redactError(err)}`);
    }
    await Promise.all(db.claimDueActions(Date.now()).map(runOne));
  };

  /** For what allows the team more: it counts when the time to take it back is over. */
  const waitForSettings = () => {
    const dueAt = db.nextComingSettingAt();
    if (dueAt !== null) runSoon(Math.min(HOLD_MS, Math.max(0, dueAt - Date.now())));
  };

  const runSoon = (inMs: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      runDue().catch((err) => {
        if (!deps.isDisposed()) room.log.warn(`Could not carry out what the owner pressed: ${redactError(err)}`);
      });
    }, inMs);
    timers.add(timer);
  };

  // What the last run of the plugin left behind. By then Cloudroom is up, and every row is due.
  db.releaseCutOffActions();
  runSoon(HOLD_MS);

  const takenBack = new BoundedMap<string, true>(50);
  const pressesSeen = () => JSON.parse(db.getMeta(PRESSES_SEEN) ?? "[]") as [press: string, key: string][];
  const keepPresses = (seen: readonly [press: string, key: string][]) => db.setMeta(PRESSES_SEEN, JSON.stringify(seen.slice(0, 100)));

  return {
    waitForSettings,

    async hold(raw: OwnerAct): Promise<{ outcome: "held" | "taken" | "settled" | "no_proof"; snapshot: BoardSnapshot }> {
      // He gets back what he wrote for a new project as he wrote it. What is secret in it is hidden when it is carried out.
      const act = raw.kind === "new_project" ? raw : cleanFreeText(raw);
      if (act.kind === "answer" && act.selectedChoices.length === 0 && !act.manualAnswer?.trim() && !act.responsePayload) {
        throw new Error("EMPTY_ANSWER");
      }
      // Never before the answer that he changes with this one, also when the clock was set back since.
      const createdAt = Math.max(Date.now(), (act.kind === "answer" && db.getDecision(act.id)?.answeredAt) || 0);
      const press = act.kind === "new_project" ? act.press : undefined;
      const arrivedAs = press && pressesSeen().find(([seen]) => seen === press)?.[1];
      // What did not work may be tried again with the same press.
      if (arrivedAs && !db.listFailedActions().some(({ key }) => key === arrivedAs)) {
        return { outcome: "taken", snapshot: publishSnapshot(room, db) };
      }
      const matter = act.kind === "new_project" ? await deps.newProject.describe(act) : matterOf(act, createdAt);
      if (!matter) return { outcome: "settled", snapshot: publishSnapshot(room, db) };
      if (act.kind === "approve" && (await approvalLacksProof(room, db, act.id, act.note))) {
        return { outcome: "no_proof", snapshot: publishSnapshot(room, db) };
      }
      const kept: KeptAct =
        act.kind === "solution" && act.solutionRank !== undefined ? { ...act, solutionTitle: listedSolution(act).title } : act;
      takenBack.delete(matter.key);
      const held = db.holdAction({ ...matter, kind: act.kind, act: kept, dueAt: Date.now() + HOLD_MS, createdAt });
      if (held) runSoon(HOLD_MS);
      if (held && press) keepPresses([[press, matter.key], ...pressesSeen().filter(([seen]) => seen !== press)]);
      return { outcome: held ? "held" : "taken", snapshot: publishSnapshot(room, db) };
    },

    /** Asked again because its answer got lost, it says the same again. */
    undo(key: string): { undone: boolean; snapshot: BoardSnapshot } {
      const undone = db.takeBackHeldAction(key) || takenBack.has(key);
      if (undone) takenBack.set(key, true);
      // He may send the same words again.
      if (undone) keepPresses(pressesSeen().filter(([, row]) => row !== key));
      return { undone, snapshot: publishSnapshot(room, db) };
    },

    repeat(key: string): { snapshot: BoardSnapshot } {
      db.repeatHeldAction(key, Date.now());
      runSoon(0);
      return { snapshot: publishSnapshot(room, db) };
    },

    /** The regular check: what a timer missed, and failures that nobody has to see any more. */
    async sweep(): Promise<void> {
      if (deps.isDisposed()) return;
      const now = Date.now();
      let dropped = 0;
      for (const failed of db.listFailedActions()) {
        const act = failed.act as KeptAct;
        const isOpen =
          act.kind === "new_project" || matterOf(act, failed.createdAt) !== null || whyUnheard(act, failed) === failed.error;
        if (isOpen && now - failed.createdAt < FAILED_FOR_AT_MOST_MS) continue;
        db.dropHeldAction(failed.key);
        dropped += 1;
      }
      if (dropped > 0) publishSnapshot(room, db);
      await runDue();
    },

    dispose(): void {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
