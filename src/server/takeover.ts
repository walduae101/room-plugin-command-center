import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import { cutAtWord } from "../shared/cut-text";
import { SHOWN } from "../shared/field-limits";
import { heldKey } from "../shared/held-action";
import { isolated } from "../shared/isolated";
import { computerUseTitle } from "../shared/owner-queue";
import { taskName, type TakeoverKind, type TakeoverSession, type TaskItem } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { notePagesLeftOpen, revealOrReleaseTaskBrowser } from "./browser-and-terminal";
import type { ExecutiveCenterDb } from "./db";
import {
  callOffHandBack,
  HAND_BACK_MARK,
  type HandBack,
  handBacks,
  hasOpenWork,
  noteHandBackArrived,
  removeFromQueue,
  reopenCard,
} from "./hand-back";
import { syncThreadPendingInteractions } from "./interaction-bridge";
import {
  countStops,
  isAgentStarting,
  probeThreadLiveness,
  publishSnapshot,
  retireWorker,
  returnTaskToSession,
  stopThreadTree,
} from "./orchestrator";
import { sendPhonePushAlert, waitsForOwner } from "./phone-push";
import { cleanFreeText, redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";
import { noteSignIns } from "./sign-ins";
import {
  dropFeedback,
  isExplicitlyStoppedTask,
  joinFeedback,
  keepFeedback,
  unheardFeedback,
} from "./task-start";

async function bestEffortRevokeComputerUse(
  room: RoomPluginApi,
  threadId: string | null,
): Promise<void> {
  if (!threadId || typeof room.sdk?.plugins?.callRpc !== "function") return;
  try {
    await room.sdk.plugins.callRpc({
      pluginId: "computer-use",
      method: "revokeThread",
      input: { threadId },
      outputSchema: z.unknown(),
    });
  } catch {
    // Non-fatal: thread may not hold a computer-use grant.
  }
}

/**
 * Gives the owner an undisturbed session: the agent's turn ends, its browser tabs and its
 * desktop access are released, and the thread stays open and visible. With `keepTurn` the agent goes on
 * waiting for the owner's answer to a prompt, which a stop would take away.
 * True when Cloudroom could not confirm that the agent stopped, so it may still change files.
 */
async function releaseSessionToOwner(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: { taskId: string; threadId: string; browserTabId?: string | null; keepTurn?: boolean },
): Promise<boolean> {
  await callOffHandBack(room, db, input.threadId);
  let stopUnconfirmed = false;
  if (!input.keepTurn) {
    const stopped = await stopThreadTree(room, input.threadId);
    if (!stopped.includes(input.threadId)) {
      const { state, status } = await probeThreadLiveness(room, input.threadId);
      stopUnconfirmed = state !== "dead" || status === "stopping";
    }
    await revealOrReleaseTaskBrowser(room, db, {
      taskId: input.taskId,
      tabId: input.browserTabId ?? null,
      releaseLease: true,
      releaseAll: true,
    }).catch(() => undefined);
    await bestEffortRevokeComputerUse(room, input.threadId);
  }
  if (typeof room.sdk?.threads?.update === "function") {
    try {
      await room.sdk.threads.update({ threadId: input.threadId, visibility: "visible" });
    } catch {
      // Non-fatal.
    }
  }
  return stopUnconfirmed;
}

/**
 * Two attempts can compete for a task, each in its own folder. The owner and the hand-back need
 * exactly 1 session: the attempts end, and the one that asked for the owner, or the first when the
 * task has no session of its own, becomes the task's session. No folder is deleted.
 */
async function endAttemptsForOwner(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  askingThreadId?: string | null,
): Promise<TaskItem> {
  const state = task.tournamentState;
  if (!state?.active) return task;
  const kept =
    state.candidates.find((c) => c.threadId === askingThreadId) ??
    (task.activeThreadId ? null : (state.candidates[0] ?? null));
  const updated = db.updateTask(
    task.id,
    {
      ...(kept ? { activeThreadId: kept.threadId, environmentId: kept.environmentId } : {}),
      tournamentState: {
        ...state,
        active: false,
        winnerIndex: kept?.index ?? null,
        candidates: state.candidates.map((c) => ({
          ...c,
          status: c === kept ? "selected" : "discarded",
        })),
      },
    },
    "owner",
  );
  await Promise.all(
    state.candidates.filter((c) => c !== kept).map((c) => retireWorker(room, task.id, c.threadId)),
  );
  return updated;
}

/** A finished task's folder is merged and removed in the background, so nobody may start to work in it. */
export const TASK_FINISHED_ERROR =
  "TASK_FINISHED: this task is approved and closed, so there is no session to hand over.";

/** Stepping into the session of a task he stopped means that its work goes on. */
function endOwnerStop(db: ExecutiveCenterDb, taskId: string): void {
  if (db.getTask(taskId)?.blockedKind === "owner_hold") {
    db.updateTask(taskId, { stage: "doing" }, "owner");
  }
}

/** What a GM tool answers when it is asked to start or replace the agent of such a task. */
export const OWNER_HAS_CONTROL_ERROR =
  "OWNER_HAS_CONTROL: a live takeover card is open for this task. The work continues when the owner hands it back; do not start, stop or replace its agent.";

export function isOpenTakeover(session: TakeoverSession): boolean {
  return session.status === "waiting_human" || session.status === "human_active";
}

/** The session the owner has now. `stopUnconfirmed`: its agent has not confirmed yet that it stopped. */
type OwnersSession = { session: TakeoverSession; threadId: string | null; stopUnconfirmed: boolean };

/** The task's own thread now; the one on the card can be older. */
function currentTakeoverThreadId(db: ExecutiveCenterDb, session: TakeoverSession): string | null {
  const active = db.getTask(session.taskId)?.activeThreadId;
  if (active) return active;
  return session.threadId.startsWith("detached_") ? null : session.threadId;
}

/**
 * Agent -> Human Live Takeover handoff.
 * Preserves the active thread, worktree, and browser tab intact while releasing leases
 * and revealing the session to the owner.
 */
function sanitizeExternalHttpUrl(
  raw: string | null | undefined,
  requireHttps = false,
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    if (parsed.protocol === "https:") return parsed.toString().slice(0, 1000);
    if (parsed.protocol === "http:" && (!requireHttps || isLocal)) {
      return parsed.toString().slice(0, 1000);
    }
    return null;
  } catch {
    return null;
  }
}

/** "Will you hand it back?" in the words of a manager. */
const ASKS_FOR_HAND_BACK =
  /(?:إعادة|اعادة|إرجاع|تعيد|تعد|أعيد|أعد|أرجع|ترجع)\s+(?:\S+\s+)?التحكم|أنهيت|استئناف الوكيل|\b(?:hand|give|giving|return)\w*\s+(?:\S+\s+){0,2}(?:back|control)\b/iu;

/** A question that only asks him to press the button of a card he already has. No answer to it would close that card. */
export function askedOnHisCard(db: ExecutiveCenterDb, taskId: string, words: readonly string[]): string | null {
  if (!db.findOpenTakeoverByTask(taskId) || !ASKS_FOR_HAND_BACK.test(words.join("\n"))) return null;
  return "OWNER_ALREADY_ASKED: The owner has not seen this question. He already has a card for this task, and only its own buttons give the work back to the team. Go on with other work, and ask only what that card does not ask.";
}

export async function requestAgentTakeoverHandoff(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    taskId: string;
    kind: TakeoverKind;
    summary: string;
    targetUrl?: string | null;
    browserTabId?: string | null;
    desktopAppName?: string | null;
    terminalId?: string | null;
    interactionId?: string | null;
    instructionsForHuman?: string | null;
    /** The session that asks; a task with 2 competing attempts goes on in this one. */
    askingThreadId?: string | null;
  },
): Promise<TakeoverSession> {
  input = cleanFreeText(input);
  const asked = db.getTask(input.taskId);
  if (!asked) throw new Error(`Task not found: ${input.taskId}`);
  const project = db.getProject(asked.projectId);
  if (project?.capabilityPolicy?.allowLiveTakeover === false) {
    throw new Error("Live takeover is disabled by project capability policy.");
  }
  const task = await endAttemptsForOwner(room, db, asked, input.askingThreadId);
  const requireHttps =
    input.kind === "browser_auth" ||
    input.kind === "payment_or_store" ||
    input.kind === "secret_or_key";
  const safeTargetUrl = sanitizeExternalHttpUrl(input.targetUrl, requireHttps);
  const threadId = task.activeThreadId ?? `detached_${task.id}`;

  const existing = db.findOpenTakeoverByTask(task.id);
  // How a step of this kind ends stands on his card.
  const words = (input.instructionsForHuman ?? "").trim().slice(0, 900);
  const summary = cutAtWord(input.summary, SHOWN.summary);
  const session = existing
    ? db.updateTakeoverSession(existing.id, {
        kind: input.kind,
        // Asking again never takes the session away from an owner who is already in it.
        status: existing.status,
        threadId,
        agentError: null,
        summary,
        instructionsAr: words,
        instructionsEn: words,
        targetUrl: safeTargetUrl ?? existing.targetUrl,
        browserTabId: input.browserTabId ?? existing.browserTabId,
        desktopAppName: input.desktopAppName ?? existing.desktopAppName,
        terminalId: input.terminalId ?? existing.terminalId,
        interactionId: input.interactionId ?? existing.interactionId,
      })!
    : db.createTakeoverSession({
        taskId: task.id,
        projectId: task.projectId,
        threadId,
        kind: input.kind,
        status: "waiting_human",
        summary,
        instructionsAr: words,
        instructionsEn: words,
        targetUrl: safeTargetUrl,
        browserTabId: input.browserTabId ?? null,
        desktopAppName: input.desktopAppName ?? null,
        terminalId: input.terminalId ?? null,
        interactionId: input.interactionId ?? null,
        originalVisibility: task.threadVisibility,
      });

  // Release any exclusive browser lock and unhide thread if policy permits.
  if (task.activeThreadId) {
    if (project?.capabilityPolicy?.autoUnhideOnTakeover !== false) {
      await revealOrReleaseTaskBrowser(room, db, {
        taskId: task.id,
        tabId: input.browserTabId ?? null,
        releaseLease: true,
      }).catch(() => undefined);
    }
  }

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: task.assignedSeatId,
    kind: "takeover_requested",
    summary: sayInBoardLanguage(db)(`يحتاج هذا العمل إليك: ${cutAtWord(summary, 220)}`, `This work needs you: ${cutAtWord(summary, 220)}`),
  });
  // A sign-in to a service of Cloudroom has a card of its own.
  noteSignIns(room, db);
  // He is in it already, or he has put it off.
  const about = { kind: "takeover", id: session.id } as const;
  if (!waitsForOwner(db, about)) return session;

  const say = sayInBoardLanguage(db);
  const projectName = project?.name ?? task.projectId;
  const forComputer = input.kind === "computer_use_grant";
  const title = forComputer
    ? computerUseTitle(session.desktopAppName, projectName, db.getLocale() === "ar")
    : say("خطوة لا يكملها غيرك", "A step only you can do");
  const work = isolated(taskName(task));
  const reason = forComputer
    ? say(`ابدأ حين تكون أمام جهازك. العمل: ${work}`, `Start when you are at your computer. The work: ${work}`)
    : words.split("\n", 1)[0]!.trim() || summary;
  sendScreenNotice(room, {
    key: heldKey.handBack(session.id),
    kind: "takeover",
    projectId: task.projectId,
    projectName,
    taskId: task.id,
    title,
    reason: reason.slice(0, 260),
    createdAt: Date.now(),
  });
  void sendPhonePushAlert(room, db, {
    category: "takeover",
    about,
    threadId: task.activeThreadId,
    title: forComputer ? title : say(`${title} في ${isolated(projectName)}`, `${title} in ${isolated(projectName)}`),
    text: reason.slice(0, 240),
  }).catch(() => undefined);

  return session;
}

/**
 * Human -> Agent proactive Live Takeover on any running task.
 * Stops the active turn safely (keeping worktree/tabs intact), revokes browser/computer-use
 * locks so the user never fights the agent, and unhides the thread for split-pane opening.
 */
export async function takeOverTaskLive(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
): Promise<OwnersSession> {
  const found = db.getTask(taskId);
  if (!found) throw new Error(`Task not found: ${taskId}`);
  if (found.stage === "done") throw new Error(TASK_FINISHED_ERROR);
  const task = await endAttemptsForOwner(room, db, found);
  const threadId = task.activeThreadId ?? null;
  endOwnerStop(db, task.id);

  const existing = db.findOpenTakeoverByTask(task.id);
  const session = existing
    ? db.updateTakeoverSession(existing.id, {
        status: "human_active",
        ...(threadId ? { threadId } : {}),
        // The team no longer asks for his computer: he does the work himself.
        ...(existing.kind === "computer_use_grant"
          ? { kind: "manual_override" as const, summary: task.title.slice(0, 500), instructionsAr: "", instructionsEn: "" }
          : {}),
      })!
    : db.createTakeoverSession({
        taskId: task.id,
        projectId: task.projectId,
        threadId: threadId ?? `detached_${task.id}`,
        kind: "manual_override",
        status: "human_active",
        summary: task.title.slice(0, 500),
        originalVisibility: task.threadVisibility,
      });

  const stopUnconfirmed =
    threadId !== null &&
    (await releaseSessionToOwner(room, db, {
      taskId: task.id,
      threadId,
      browserTabId: session.browserTabId,
    }));

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: null,
    kind: "takeover_human_active",
    summary: sayInBoardLanguage(db)(`أخذت التحكم في هذا العمل: ${task.title}`, `You took control of this work: ${task.title}`).slice(0, 260),
  });

  return { session, threadId, stopUnconfirmed };
}

/**
 * Sends the hand-back to the task's session, with the instructions that waited there meanwhile. After
 * "failed" a new agent has to go on instead.
 */
async function sendHandBack(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  card: TakeoverSession,
  task: TaskItem,
  threadId: string,
  text: string,
): Promise<"delivered" | "failed" | "overtaken"> {
  if (typeof room.sdk?.threads?.send !== "function") return "failed";
  returnTaskToSession(threadId);
  const news = unheardFeedback(db, task, threadId);
  const handBack: HandBack = {
    card,
    waits: true,
    feedbackIds: news.map((f) => f.id),
    queuedMessageId: null,
    overtakenBy: null,
  };
  handBacks.set(threadId, handBack);
  const giveUp = () => {
    if (handBacks.get(threadId) === handBack) handBacks.delete(threadId);
    return handBack.overtakenBy === "owner" ? "overtaken" : "failed";
  };
  try {
    const answer = await room.sdk.threads.send({
      threadId,
      mode: "queue-if-active",
      input: [
        { type: "text", text: [text, joinFeedback(news)].filter(Boolean).join("\n\n"), mentions: [] },
      ],
    });
    const queued = answer?.delivery === "queued" ? answer.queuedMessage : null;
    handBack.queuedMessageId = queued?.id ?? null;
    if (!queued) noteHandBackArrived(db, threadId, handBack);
    // The message.dispatch hook holds it until the provider's limit resets, which can take
    // hours. Another model can go on now.
    const heldForProvider =
      queued?.waitingOn?.kind === "plugin" &&
      queued.waitingOn.pluginId === room.pluginId &&
      !db.getProject(card.projectId)?.pausedByOwner;
    if (!handBack.overtakenBy && !heldForProvider) return "delivered";
    if (queued && (await removeFromQueue(room, threadId, queued.id))) return giveUp();
    if (!handBack.overtakenBy) {
      noteHandBackArrived(db, threadId, handBack);
      return "delivered";
    }
    await stopThreadTree(room, threadId);
    return giveUp();
  } catch (err) {
    room.log.warn(
      `Takeover hand-back to ${threadId} was not delivered: ${redactSensitiveText(String(err)).slice(0, 240)}`,
    );
    return giveUp();
  }
}

export async function markTakeoverHumanActive(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  takeoverId: string,
): Promise<OwnersSession> {
  const existing = db.getTakeoverSession(takeoverId);
  if (!existing) throw new Error(`Takeover session not found: ${takeoverId}`);
  const threadId = currentTakeoverThreadId(db, existing);
  // A late press on a closed card must not stop the agent that is working again.
  if (!isOpenTakeover(existing)) return { session: existing, threadId, stopUnconfirmed: false };
  endOwnerStop(db, existing.taskId);
  const updated = db.updateTakeoverSession(existing.id, {
    status: "human_active",
    ...(threadId ? { threadId } : {}),
  })!;
  const asksForAnswer = existing.kind === "computer_use_grant" || existing.kind === "secret_or_key";
  const stopUnconfirmed =
    threadId !== null &&
    (await releaseSessionToOwner(room, db, {
      taskId: existing.taskId,
      threadId,
      browserTabId: existing.browserTabId,
      keepTurn: asksForAnswer && (await syncThreadPendingInteractions(room, db, threadId)).length > 0,
    }));
  return { session: updated, threadId, stopUnconfirmed };
}

/** He has stepped into it, or pressed its button: his words count before they are sent, and also when that failed. */
export const isInHisHands = (db: ExecutiveCenterDb, card: TakeoverSession): boolean =>
  card.status !== "waiting_human" || db.listHeldActions().some((act) => act.key === heldKey.handBack(card.id));

type Asked = Pick<TakeoverSession, "kind" | "instructionsAr" | "summary">;
/** An agent that asks again writes its new request on the same card: a sign-in can stand where a phone stood. */
export const asksTheSame = (a: Asked, b: Asked): boolean =>
  a.kind === b.kind && a.instructionsAr === b.instructionsAr && a.summary === b.summary;

/**
 * Hands control back to the same thread and environment with an optional owner note and the messages
 * that arrived meanwhile. A thread whose agent failed is replaced by `fallbackRedispatch`, which throws
 * when the work does not go on. Then the card stays, with the note.
 */
export async function resumeTaskFromTakeover(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    takeoverId: string;
    ownerNote?: string;
    /**
     * The board closes the card itself: the owner has done nothing, and the agent goes on without him. `card` is the
     * one that was judged. Where he has it in his hands by now, or it asks something else, it stays open.
     */
    byBoard?: { reason: string; card: TakeoverSession };
    fallbackRedispatch?: (taskId: string, feedback: string) => Promise<void>;
  },
): Promise<TakeoverSession> {
  const card = db.getTakeoverSession(input.takeoverId);
  if (!card) throw new Error(`Takeover session not found: ${input.takeoverId}`);
  if (!isOpenTakeover(card)) return card;
  if (hasOpenWork(db, card.taskId)) {
    // While the card is still open, so that nothing else acts on the task during this wait.
    await notePagesLeftOpen(room, db, card, currentTakeoverThreadId(db, card));
  }
  const existing = db.getTakeoverSession(card.id) ?? card;
  if (!isOpenTakeover(existing)) return existing;
  if (input.byBoard) {
    if (!asksTheSame(existing, input.byBoard.card)) return existing;
    // The wish for his computer goes all the same: another rule of his has ended it.
    if (existing.kind !== "computer_use_grant" && isInHisHands(db, existing)) return existing;
  }
  const note =
    input.ownerNote === undefined
      ? existing.ownerNote
      : redactSensitiveText(input.ownerNote).trim().slice(0, 800);
  // Closed first, so the agent's own events count again. `resolvedAt` follows when the agent has
  // the message: a plugin restart in between opens the card again.
  db.updateTakeoverSession(existing.id, { status: "resumed", ownerNote: note });

  const task = db.getTask(existing.taskId);
  if (task && task.stage !== "done") {
    const continuation = [
      `${HAND_BACK_MARK} (${existing.kind})`,
      note ? `Owner note: ${note}` : "",
      input.byBoard?.reason ??
        (existing.kind === "computer_use_grant"
          ? `The owner has not allowed anything yet: only his answer to the request of Cloudroom does. ${note ? "Unless his note says otherwise, ask" : "Ask"} for it now with the \`room-cli computer-use\` command that this step needs, and stay in your turn until he has answered.`
          : note
            ? ""
            : input.ownerNote === undefined
              ? "The task was started again. Check yourself whether the manual step is done."
              : "The owner finished the manual step."),
      "Resume this task step from where you left off. Verify the updated state before submitting evidence. Other tasks may have changed files in this folder while you waited: look at the current files before you edit them. Messages that arrived while the owner had control follow, if there are any.",
    ]
      .filter(Boolean)
      .join("\n");
    const stopsBefore = countStops(task.id);
    let keptId: string | null = null;
    try {
      if (isAgentStarting(task.id)) throw new Error("An agent of this task is just starting.");
      const threadId = existing.agentError ? null : currentTakeoverThreadId(db, existing);
      const delivery = threadId
        ? await sendHandBack(room, db, existing, task, threadId, continuation)
        : "failed";
      if (delivery === "overtaken") throw new Error("The owner stopped it or stepped in again.");
      if (!hasOpenWork(db, task.id)) {
        // Finished or deleted while the message was on its way: there is nothing to go on with.
        if (threadId && delivery === "delivered") {
          await callOffHandBack(room, db, threadId);
          await stopThreadTree(room, threadId);
        }
      } else if (delivery === "delivered") {
        db.updateTask(
          task.id,
          {
            stage: "doing",
            activeThreadId: threadId,
            lastError: null,
            lastHeartbeatAt: Date.now(),
          },
          "owner",
        );
      } else if (input.fallbackRedispatch) {
        keptId = keepFeedback(db, task.id, continuation, null);
        await input.fallbackRedispatch(task.id, continuation);
        if (countStops(task.id) !== stopsBefore && isExplicitlyStoppedTask(db.getTask(task.id))) {
          throw new Error("The owner stopped it while the new agent was starting.");
        }
      } else {
        throw new Error("The task has no thread to hand back to.");
      }
    } catch (err) {
      // The next hand-back brings its own note.
      if (keptId) dropFeedback(db, task.id, [keptId]);
      room.log.warn(
        `Takeover hand-back failed for ${task.id}: ${redactSensitiveText(String(err)).slice(0, 300)}`,
      );
      if (hasOpenWork(db, task.id)) {
        reopenCard(db, existing);
        publishSnapshot(room, db);
        throw new Error(
          db.getLocale() === "ar"
            ? "لم يصل التسليم إلى الوكيل. البطاقة ما زالت مفتوحة وملاحظتك محفوظة، فجرّب مرة أخرى."
            : "The hand-back did not reach the agent. The card is still open and your note is saved. Try again.",
        );
      }
    }
  }

  return db.updateTakeoverSession(existing.id, { resolvedAt: Date.now() }) ?? existing;
}
