import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { InteractionUiBlock } from "../shared/generative-ui-model";
import type { DecisionCard, InteractionUiSpec, TaskItem } from "../shared/model";
import { taskName } from "../shared/governance-policy";
import { classifyOwnerAnswerIntent } from "../shared/owner-answer-intent";
import { saidNo } from "../shared/owner-meaning";
import { latestResults } from "../shared/latest-results";
import { isOpenDeviceCheck } from "../shared/owner-gates";
import {
  areProjectChecks,
  describeCheckResult,
  isMergeStuck,
  isMergeUnderWay,
  mergeStatusLabel,
  type MergeQueueStatus,
} from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { asHeMeant } from "./owner-answers";
import { askOwnerAboutGate } from "./owner-decisions";

/** Work that has to end before the owner can be asked about the result. */
export function findUnfinishedWork(tasks: readonly TaskItem[]): TaskItem[] {
  return tasks.filter((t) => t.stage !== "done" || isMergeUnderWay(t.mergeStatus));
}

/** He accepted when he chose the first option, wrote a plain yes and nothing else, or pressed that his words are one. */
export function acceptsFinalResult(card: DecisionCard, selected: readonly string[], manual: string | null): boolean {
  if (saidNo(card.pressed)) return false;
  if (selected.length > 0) return selected.includes(card.choices[0]!);
  if (card.pressed) return true;
  return /^(?:yes|ok|okay|accept(?:ed)?|approved?|agreed|نعم|موافق|أوافق|اوافق|أعتمد|اعتمد|معتمد|تمام)[\s.!،,]*$/iu.test(
    manual?.trim() ?? "",
  );
}

/** He puts the answer off, with the quick reply, a few words or a press. A longer text says what is missing. */
export function putsOffFinalResult(card: DecisionCard, selected: readonly string[], manual: string | null): boolean {
  if (card.pressed) return card.pressed.meant === "wait";
  if (selected.length > 0 || !manual) return false;
  return (
    classifyOwnerAnswerIntent(manual, "question") === "hold" ||
    (manual.trim().split(/\s+/).length <= 4 && classifyOwnerAnswerIntent(manual, "task") === "hold")
  );
}

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** What the owner decides on: the goal, the finished work, the checks that really ran, pictures. */
function buildFinalApprovalUiSpec(db: ExecutiveCenterDb, projectId: string): InteractionUiSpec {
  const ar = db.getLocale() === "ar";
  const project = db.getProject(projectId);
  const tasks = db.listProjectTasks(projectId).filter((t) => t.stage === "done");
  const outside = tasks.filter((t) => isMergeStuck(t.mergeStatus));
  const checked = tasks.filter((t) => t.lastExecutionReceipt?.commands.some((c) => c.source === "harness"));
  const passed = checked.filter((t) => t.lastExecutionReceipt!.harnessPassed === true);
  const blocks: InteractionUiBlock[] = [];
  if (outside.length > 0) {
    blocks.push({
      type: "callout_banner",
      tone: "warn",
      title: ar
        ? `عمل منجز لم يدخل المشروع بعد: ${outside.length}`
        : `Finished work that is not in the project yet: ${outside.length}`,
      body: clip(
        outside
          .map((t) => `${clip(taskName(t), 90)} (${mergeStatusLabel(t.mergeStatus as MergeQueueStatus, ar)})`)
          .join(ar ? "، " : ", "),
        500,
      ),
    });
  }
  const deviceChecks = [...new Set(tasks.flatMap((t) => db.getSubmission(t.id).evidence.flatMap((e) => e.caveats)))].filter(isOpenDeviceCheck);
  if (deviceChecks.length > 0) {
    blocks.push({
      type: "callout_banner",
      tone: "warn",
      title: ar
        ? `لم يُفحص بعد على الجهاز نفسه: ${deviceChecks.length}`
        : `Not yet checked on the device itself: ${deviceChecks.length}`,
      body: clip(deviceChecks.slice(0, 5).map((c) => clip(c, 110)).join(ar ? "، " : ", "), 500),
    });
  }
  blocks.push({
    type: "metric_strip",
    items: [
      { label: ar ? "المهام المنجزة" : "Finished tasks", value: String(tasks.length), tone: "neutral" },
      {
        label: ar ? "مهام نجحت فحوصها" : "Tasks with passed checks",
        value: checked.length === 0 ? (ar ? "لم تُشغَّل فحوص" : "No checks ran") : `${passed.length}/${tasks.length}`,
        tone: passed.length === tasks.length ? "good" : "warn",
      },
    ],
  });
  if (project?.ultimateGoal.trim()) {
    blocks.push({
      type: "callout_banner",
      tone: "info",
      title: ar ? "الهدف الذي حددته" : "The goal you set",
      body: clip(project.ultimateGoal, 500),
    });
  }
  const titles = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt).map((t) => clip(taskName(t), 90));
  const more = titles.length - 8;
  blocks.push({
    type: "callout_banner",
    tone: "success",
    title: ar ? "ما أُنجز" : "What was done",
    body: clip(
      `${titles.slice(0, 8).join(ar ? "، " : ", ")}${more > 0 ? (ar ? `، و${more} غيرها` : `, and ${more} more`) : ""}`,
      500,
    ),
  });
  if (checked.length > 0) {
    // What did not pass comes first.
    const order = [...checked].sort(
      (a, b) => Number(passed.includes(a)) - Number(passed.includes(b)) || b.updatedAt - a.updatedAt,
    );
    blocks.push({
      type: "step_timeline",
      title: ar ? "الفحوص التي شُغّلت فعلًا" : "Checks that really ran",
      steps: order.slice(0, 8).map((t) => ({
        actor: clip(taskName(t), 80),
        summary: clip(describeCheckResult(t.lastExecutionReceipt!, areProjectChecks(t.lastExecutionReceipt!, project?.verifyCommands ?? []), ar), 260),
        outcome: t.lastExecutionReceipt!.harnessPassed === true ? "passed" : t.lastExecutionReceipt!.harnessPassed === false ? "failed" : "tried",
      })),
    });
  }
  const pictures = latestResults(db.getSnapshot(), { projectId, limit: 3, finishedOnly: true });
  if (pictures.length > 0) {
    blocks.push({
      type: "visual_compare",
      mode: "gallery",
      items: pictures.map((p) => ({ id: p.taskId, label: clip(taskName(tasks.find((t) => t.id === p.taskId) ?? p), 120), imagePath: p.images[0]! })),
    });
  }
  return { version: 1, archetype: "general_clarification", generatedBy: "board_report", blocks, generatedAt: Date.now() };
}

/**
 * The last of the owner's 5 decisions: only he says that a project is finished. `summary` is what the
 * project manager reports; null when he was asked to check the goal and confirmed nothing.
 */
export function askFinalApproval(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  summary: string | null,
): DecisionCard {
  const ar = db.getLocale() === "ar";
  const project = db.getProject(projectId);
  const card = askOwnerAboutGate(room, db, {
    projectId,
    gate: "final_launch_signoff",
    prompt: ar
      ? `انتهت مهام «${project?.name ?? projectId}». هل تعتمد النتيجة النهائية؟`
      : `The tasks of "${project?.name ?? projectId}" are finished. Do you accept the final result?`,
    choices: ar
      ? ["أعتمد: المشروع مكتمل", "ليس بعد: سأكتب ما ينقص"]
      : ["Accept: the project is completed", "Not yet: I will write what is missing"],
    recommendation: summary?.trim()
      ? `${ar ? "ملخص مدير المشروع: " : "The project manager's summary: "}${summary.trim()}`
      : ar
        ? "طُلب من مدير المشروع أكثر من مرة أن يقارن النتيجة بالهدف. لم يُضف عمل جديد، ولم يصل تأكيد بأن كل شيء مكتمل."
        : "The project manager was asked more than once to compare the result with the goal. No new work came of it, and no confirmation that everything is complete either.",
    uiSpec: buildFinalApprovalUiSpec(db, projectId),
  });
  db.setFinalRound(projectId, {
    audits: 0,
    lastAuditAt: 0,
    ...db.getFinalRound(projectId),
    doneCount: db.listProjectTasks(projectId).length,
    decisionId: card.id,
    summary: summary?.trim() || null,
    askAgainAt: undefined,
  });
  return card;
}

/**
 * What a manager may do instead of closing a project: ask the owner, once per result.
 * Returns the question, or why he is not asked.
 */
export function proposeCompletion(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  summary: string | null,
): DecisionCard | string {
  const project = db.getProject(projectId);
  if (!project || project.hidden || project.pausedByOwner) {
    return "PROJECT_AT_REST: The owner paused or hid this project. Nothing was changed.";
  }
  const open = db.getOpenFinalApproval(projectId);
  if (open) return open;
  const tasks = db.listProjectTasks(projectId);
  const unfinished = findUnfinishedWork(tasks);
  if (tasks.length === 0 || unfinished.length > 0) {
    return `NOT_FINISHED: ${
      tasks.length === 0
        ? "The project has no finished task yet."
        : `${unfinished.length} task(s) are not finished or not merged yet: ${unfinished
            .slice(0, 5)
            .map((t) => `${t.id} (${clip(taskName(t), 60)})`)
            .join(", ")}.`
    } Nothing was changed. Only the owner completes a project; he is asked when all work is done.`;
  }
  const round = db.getFinalRound(projectId);
  if (round?.decisionId && round.doneCount === tasks.length) {
    const card = db.getDecision(round.decisionId);
    return `ALREADY_ANSWERED: The owner was asked about exactly this result${card?.answer ? ` and answered: ${clip(asHeMeant(card.answer, card.pressed, false), 200)}` : ""}. Nothing was changed. Ask again only after more work is finished.`;
  }
  return askFinalApproval(room, db, projectId, summary);
}

/**
 * While the question waits: work that the owner started takes it back, and a merge that ends changes
 * what he sees. Open work also ends a round that was answered, and an answer that was put off is asked
 * for again. Returns whether the board changed.
 */
export function followFinalApproval(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  now = Date.now(),
): boolean {
  const round = db.getFinalRound(projectId);
  if (!round) return false;
  const tasks = db.listProjectTasks(projectId);
  const card = db.getOpenFinalApproval(projectId);
  if (!card) {
    if (tasks.some((t) => t.stage !== "done")) db.endFinalRound(projectId);
    else if (round.askAgainAt && now >= round.askAgainAt) {
      askFinalApproval(room, db, projectId, round.summary ?? null);
      return true;
    }
    return false;
  }
  if (tasks.some((t) => t.stage === "doing" || t.stage === "review")) {
    db.endFinalRound(projectId);
    return true;
  }
  const spec = buildFinalApprovalUiSpec(db, projectId);
  if (JSON.stringify(spec.blocks) === JSON.stringify(card.uiSpec?.blocks)) return false;
  db.updateDecisionUiSpec(card.id, spec);
  return true;
}
