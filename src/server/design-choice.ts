import { stat } from "node:fs/promises";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { heldKey } from "../shared/held-action";
import { normalizeForMatching } from "../shared/owner-gates";
import { firstRoundOf } from "../shared/owner-queue";
import { rankDesignOptionsByTaste, type DecisionCard, type DesignOption, type ProjectProfile, type TaskItem } from "../shared/model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import {
  extractFileExtension,
  IMAGE_EXTENSIONS,
  isPathInsideRoots,
  isSafeAbsoluteLocalPath,
  isSensitiveLocalFile,
} from "./evidence-media";
import { buildDecisionUiSpec } from "./generative-ui";
import { kickAutoSwarmQueue, publishSnapshot, requestTaskChanges, restForLook, tasksPutOffFor, tellProjectGm, tellWorker } from "./orchestrator";
import { asHeMeant } from "./owner-answers";
import { callOwner } from "./owner-decisions";
import { brokenRules, letTasksGoOn, replaceQuestion } from "./owner-question";
import { cleanFreeText } from "./redaction";
import { dropFeedback, implementStepIndex, isExplicitlyStoppedTask, keepFeedback } from "./task-start";
import { visibleJobOf } from "./game-work";
import {
  answerTo,
  buildAfterHisWords,
  choiceOn,
  choosesLater,
  describeLook,
  DESIGN_WAITS_MS,
  FOLLOW_HIS_WORDS,
  hasSameName,
  inShownOrder,
  isOnHold,
  isLookOfScreens,
  lookOn,
  optionOf,
  pictureFileOf,
  planAfterHisWords,
  projectLooks,
  roundBefore,
  roundsOf,
  stillToChoose,
  type ProjectLook,
} from "./visible-work";

export { DESIGN_WAITS_MS };

const PICTURE_PLACES = [
  /(?:^|\/)\.gui-cloudroom\/plugins\/(?:executive|command)-center\/(?:references|browser-evidence)\/[^/]/i,
  /(?:^|\/)\.gemini\/(?:antigravity|antigravity-cli)\/brain\/[a-z0-9_-]{8,}\/.+/i,
  /(?:^|\/)\.gui-cloudroom\/plugins\/environment-git-worktree\/host-data\/worktrees\/[^/]+\/.+/i,
];

/** A picture that is there and that the board may show: from the project's folder or from where agents keep theirs. */
async function shownPicture(project: ProjectProfile | null, option: DesignOption): Promise<string | undefined> {
  const file = option.previewPath?.trim();
  if (!file || !isSafeAbsoluteLocalPath(file) || isSensitiveLocalFile(file)) return undefined;
  const kind = extractFileExtension(file);
  if (!IMAGE_EXTENSIONS.has(kind) || kind === "svg") return undefined;
  const isPlaceForPictures = PICTURE_PLACES.some((place) => place.test(file.replaceAll("\\", "/")));
  if (!isPlaceForPictures && !(project?.sourcePath && isPathInsideRoots(file, [project.sourcePath]))) return undefined;
  const found = await stat(file).catch(() => null);
  return found?.isFile() && found.size > 0 ? file : undefined;
}

/** What the agent that builds it has to know about the chosen look. */
function lookToBuild(look: ProjectLook): string {
  return [
    look.by === "owner"
      ? `The owner has chosen (${look.card.prompt}). Build exactly this, and let later screens of the project follow it.`
      : `Build this look (${look.card.prompt}). The owner can still choose another one; you will be told.`,
    describeLook(look),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Work that people see or hear, and that is no repair and no review. */
function hasToFollow(task: TaskItem, project: ProjectProfile | null): boolean {
  const job = visibleJobOf(task, project);
  return job !== null && job !== "repair" && job !== "review";
}

/** Screens that were finished while he had not chosen: nobody works on them, so only the manager can bring them to his choice. */
function finishedMeanwhile(db: ExecutiveCenterDb, { card, by }: ProjectLook): string {
  if (!card.projectId || !isLookOfScreens(card.prompt, card.taskId ? db.getTask(card.taskId) : null)) return "";
  const project = db.getProject(card.projectId);
  const done = db.listProjectTasks(card.projectId).filter((task) => {
    if (task.id === card.taskId || (task.stage !== "review" && task.stage !== "done") || task.updatedAt < card.createdAt) return false;
    return hasToFollow(task, project);
  });
  if (done.length === 0) return "";
  const named = done.slice(0, 6).map((task) => `"${task.title}" (${task.id})`).join(", ");
  return `Finished before this was chosen, so nobody has told them: ${named}${done.length > 6 ? ` and ${done.length - 6} more` : ""}. ${
    by === "words" ? "Once it is settled which look he wants, look" : "Look"
  } whether they follow it, and make one task for all that do not.`;
}

const NOBODY_WORKS_ON_IT = "so nobody works on it by itself: give what follows from his answer to a task.";
const askerIsFinished = (asker: TaskItem) => `The task of this question (${asker.id}) is finished already, ${NOBODY_WORKS_ON_IT}`;

/** What still waits on the task from another answer about the same matter. */
function dropOlderAnswers(db: ExecutiveCenterDb, card: DecisionCard, taskId: string): void {
  const prompts = [card, ...roundsOf(db, card)].map((round) => `(${round.prompt})`);
  const isOlder = (said: string) =>
    /^(?:The owner has (?:chosen|answered in his own words)|Build this look) \(/.test(said) && prompts.some((prompt) => said.includes(prompt));
  dropFeedback(db, taskId, db.getTaskStartState(taskId).feedback.filter((f) => isOlder(f.text)).map((f) => f.id));
}

/**
 * The task goes by this now, and not by what still waits on it from another answer about the same matter. An agent
 * that can build it hears it at once and is not told again. From a later step the task goes back to the one that builds.
 */
async function giveToTask(room: RoomPluginApi, db: ExecutiveCenterDb, card: DecisionCard, taskId: string, text: string): Promise<void> {
  const task = db.getTask(taskId);
  if (!task || task.stage === "done") return;
  dropOlderAnswers(db, card, task.id);
  const building = implementStepIndex((db.getPipeline(task.pipelineTemplateId) ?? db.getPipeline("pipe_standard"))?.steps ?? []);
  keepFeedback(db, task.id, text, task.currentStepIndex > building ? building : null);
  const ownerIsIn = db.findOpenTakeoverByTask(task.id)?.status === "human_active";
  if (task.stage === "doing" && task.activeThreadId && !ownerIsIn) await tellWorker(room, db, task, task.activeThreadId);
}

/** What rested in the task of this card rests for its other screen now, if he has still to choose that one. */
function restForOther(db: ExecutiveCenterDb, card: DecisionCard): void {
  const asker = card.projectId ? tasksPutOffFor(db, card.projectId, card.id).find((task) => task.id === card.taskId) : undefined;
  const other = asker && stillToChoose(db, card);
  if (other) restOn(db, asker, { questionId: other.id, retryAt: null });
}

/** For the manager, who would otherwise start it. */
function restsStill(db: ExecutiveCenterDb, card: DecisionCard): string {
  const task = card.taskId ? db.getTask(card.taskId) : null;
  const questionId = task?.stage === "backlog" ? db.getTaskStartState(task.id).retry?.questionId : undefined;
  const other = questionId && questionId !== card.id ? db.getDecision(questionId) : null;
  return other ? `Task ${task!.id} rests still, because he has to choose about another part of it: ${other.prompt} (${other.id}).` : "";
}

/** Gives the look to the task of the card and to all tasks that rested for it, and lets those go on. */
async function handLookToTasks(room: RoomPluginApi, db: ExecutiveCenterDb, card: DecisionCard, look: string): Promise<string[]> {
  restForOther(db, card);
  const resting = card.projectId ? letTasksGoOn(db, card.projectId, card.id) : [];
  for (const id of new Set([...resting, ...(card.taskId ? [card.taskId] : [])])) await giveToTask(room, db, card, id, look);
  return resting;
}

/** He has answered this card in these seconds, and can still take it back. */
const isAnswerOnItsWay = (db: ExecutiveCenterDb, card: DecisionCard): boolean =>
  db.listHeldActions().some((act) => act.key === heldKey.answer(card.id) && act.state !== "failed");

/** The task rests for another question from now on, or until a time, or no longer. */
function restOn(db: ExecutiveCenterDb, task: TaskItem, change: { questionId?: string; retryAt: number | null } | null): void {
  const { retry } = db.getTaskStartState(task.id);
  const wait = change && retry ? { ...retry, ...change } : null;
  db.updateTaskStartState(task.id, { retry: wait });
  if (task.startWait?.code === "held") db.setTaskStartWait(task.id, wait);
}

async function tellAgent(room: RoomPluginApi, db: ExecutiveCenterDb, task: TaskItem, text: string): Promise<void> {
  if (!task.activeThreadId || db.holdForHandBack(task.id, text)) return;
  await room.sdk.threads
    .send({ threadId: task.activeThreadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] })
    .catch(() => undefined);
}

const followNow = (look: ProjectLook): string =>
  look.by === "words"
    ? `The owner answered the question about the look in his own words (${look.card.prompt}). If your screen, effect or sound belongs to it, this holds also for what you have built already.\n${describeLook(look)}\n${FOLLOW_HIS_WORDS}`
    : `A look was chosen in this project (${look.card.prompt}). If your screen, effect or sound belongs to it, follow it, also with what you have built already.\n${lookToBuild(look)}`;

/** Whoever builds another screen of the project right now would otherwise finish it in a look of its own. */
async function tellOtherScreens(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  card: DecisionCard,
  text: string,
  known: readonly string[],
): Promise<void> {
  const project = card.projectId ? db.getProject(card.projectId) : null;
  if (!card.projectId || project?.pausedByOwner) return;
  if (!isLookOfScreens(card.prompt, card.taskId ? db.getTask(card.taskId) : null)) return;
  const others = db.listProjectTasks(card.projectId).filter((task) => {
    if (task.stage !== "doing" || task.id === card.taskId || known.includes(task.id)) return false;
    return hasToFollow(task, project);
  });
  await Promise.all(others.map((task) => tellAgent(room, db, task, text)));
}

/** Of these options, the one he was shown in an earlier round: the same name, or the same picture unless it was made anew since then. */
async function seenBefore(options: readonly DesignOption[], rounds: readonly DecisionCard[]): Promise<{ option: DesignOption; round: DecisionCard } | null> {
  for (const option of options) {
    const madeAt = option.previewPath ? ((await stat(option.previewPath).catch(() => null))?.mtimeMs ?? 0) : Infinity;
    const round = rounds.find((card) => {
      const isOldPicture = madeAt <= (card.answeredAt ?? card.createdAt);
      return card.designOptions.some((shown) => hasSameName(shown, option) || (isOldPicture && pictureFileOf(shown) === pictureFileOf(option)));
    });
    if (round) return { option, round };
  }
  return null;
}

/**
 * The owner chooses how something new looks before it is built. Only the task that builds it waits for him,
 * at most `DESIGN_WAITS_MS`; at night, without pictures or where he leaves it to the team, the recommended
 * option is built at once and the card shows him what was chosen.
 */
export async function proposeDesigns(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    projectId: string;
    taskId?: string | null;
    prompt: string;
    options: DesignOption[];
    /** Why there are no pictures. Then the team chooses. */
    withoutPictures?: string;
    /** Why he shall choose again, although the project has a look. */
    newLookBecause?: string;
  },
): Promise<
  | { refusal: string }
  | { refusal: null; decision: DecisionCard; proceedWith: string; waitsForOwner: boolean; restingTaskId: string | null }
> {
  input = cleanFreeText(input);
  const project = db.getProject(input.projectId);
  const say = sayInBoardLanguage(db);
  const options = await Promise.all(
    input.options.map(async (option) => ({ ...option, previewPath: await shownPicture(project, option) })),
  );
  const unclear = brokenRules({ prompt: input.prompt, choices: options.map((o) => o.title) });
  if (unclear) return { refusal: unclear };

  const task = input.taskId ? db.getTask(input.taskId) : null;
  const reason = input.newLookBecause?.trim();
  const isLook = isLookOfScreens(input.prompt, task);
  const goesOnWith = roundBefore(db, { projectId: input.projectId, taskId: task?.id ?? null, prompt: input.prompt, options, hasReason: Boolean(reason) });
  const rounds = goesOnWith ? roundsOf(db, goesOnWith) : [];
  // The same question again, for example with better pictures, replaces the first one.
  const before = rounds.find((card) => card.status === "open" && card.blocking);
  const pressed = (card: DecisionCard) => choiceOn(card, card.manualAnswer).option;
  // Whether he took one of them or wants others, only a reader of his words knows. So the next options are welcome, once.
  const isNextRound = isLook && rounds[0]?.status === "answered" && !pressed(rounds[0]) && !isOnHold(db, rounds[0]);
  const isSame = (prompt: string) => normalizeForMatching(prompt).trim() === normalizeForMatching(input.prompt).trim();
  const answered = rounds.find((card) => isSame(card.prompt));
  const taken = answered ? pressed(answered) : null;
  if (taken && !isNextRound && !reason) {
    return {
      refusal: `ALREADY_ANSWERED: He has answered this question for this task: "${taken.title}". Nothing was sent to him. Build that. Only when he asked for other options, call again with newLookBecause and the reason.`,
    };
  }
  const looks = isLook && !isNextRound && !before ? projectLooks(db, input.projectId) : [];
  // Options for what he wants to choose later in this task are known by its wording, and by nothing else.
  const forLater = goesOnWith || !task ? undefined : looks.find((look) => look.by === "open" && look.words && look.card.taskId === task.id);
  const settled = forLater ?? looks[0];
  if (settled && (!reason || forLater)) {
    const name = settled.option?.title ?? settled.card.prompt;
    return {
      refusal: `${
        settled.by === "open" && settled.words
          ? `LOOK_IS_BEING_CHOSEN: He wants to answer the question about the look (${settled.card.prompt}) later: "${asHeMeant(settled.words, settled.card.pressed, false)}". Nothing was sent to him, and nothing is built in one of its looks before he has chosen. Go on with all other work. Once he has sent what he speaks of, have new options made after it and call again with the same prompt and newLookBecause.`
          : settled.by === "open"
            ? `LOOK_IS_BEING_CHOSEN: The owner is choosing a look for this project already (${settled.card.prompt}), so nothing was sent to him. Go on with all other work; you will be told.${settled.card.taskId === (task?.id ?? null) ? " To give this same question better options, call again with the same prompt." : ""}`
            : settled.by === "words"
              ? `LOOK_IS_BEING_CHOSEN: The owner has answered another question about the look (${settled.card.prompt}) in his own words: "${asHeMeant(settled.words ?? "", settled.card.pressed, false)}". Nothing was sent to him. The task of that question goes by them, and their agents are told by themselves.`
              : `LOOK_IS_SET: This project has its look: "${name}" (${settled.card.prompt}), ${settled.by === "owner" ? "chosen by the owner" : "chosen by the team until he chooses"}. Nothing was sent to him. Further screens follow it, and their agents are told by themselves.`
      } Only for something with an identity of its own, such as another app or a large part, or when he asked for other options (then with the same prompt as that question), call again with newLookBecause and the reason.`,
    };
  }
  const seen = reason ? null : await seenBefore(options, rounds.filter((round) => round.id !== before?.id));
  if (seen) {
    return {
      refusal: `SEEN_BEFORE: He has seen "${seen.option.title}" for this task and ${answerTo(seen.round)}. Nothing was sent to him. If he named it, build it with his changes. Otherwise have new options made after his words, with new pictures and names of their own. Only when he asked to see it again, call again with newLookBecause and the reason.`,
    };
  }

  const hisChoice = !project?.designAutopilot;
  const unseen = options.filter((option) => !option.previewPath);
  if (hisChoice && unseen.length > 0 && !input.withoutPictures?.trim()) {
    return {
      refusal: `PICTURES_MISSING: The owner chooses between pictures, so nothing was sent to him. No usable picture for: ${unseen.map((o) => o.title).join(", ")}. Build a quick page of the real screen for each option, with real content and in the size it is used in, take a screenshot, save it as png, jpg or webp in the project's folder and give its absolute path as previewPath. If that is impossible here, call again with withoutPictures and the reason; then the recommended option is built.`,
    };
  }
  const pictures = options.flatMap((option) => option.previewPath ?? []);
  if (new Set(pictures).size < pictures.length) {
    return { refusal: "SAME_PICTURE: Two options show the same picture, so he could not tell them apart. Nothing was sent to him. Give each option a screenshot of its own." };
  }
  const isLater = choosesLater(db, rounds);
  const waits = isLater || (hisChoice && unseen.length === 0 && !Boolean(db.getNightOf(input.projectId)));

  const { ranked, bestOption, matchedTraits } = rankDesignOptionsByTaste(options, db.listTastePreferences(), input.projectId);
  const chosen = bestOption ?? options[0]!;
  const likeBefore = matchedTraits.length > 0 ? say(" لأنه الأقرب إلى ما اخترته سابقًا", ", because it is closest to what you chose before") : "";
  const decision = db.askDecision({
    projectId: input.projectId,
    taskId: task?.id ?? null,
    prompt: input.prompt,
    choices: ranked.map((r) => r.option.title),
    recommendedChoices: [chosen.title],
    recommendation: isLater
      ? say(`نوصي بـ«${chosen.title}»${likeBefore}. لا يُبنى شيء قبل أن تختار.`, `We recommend "${chosen.title}"${likeBefore}. Nothing is built before you have chosen.`)
      : waits
        ? say(
            `نوصي بـ«${chosen.title}»${likeBefore}. ننتظر اختيارك ساعتين، ثم نبدأ به. يمكنك تغييره بعد ذلك أيضًا.`,
            `We recommend "${chosen.title}"${likeBefore}. We wait 2 hours for your choice, then start with it. You can still change it afterwards.`,
          )
        : say(
            `بدأ الفريق بـ«${chosen.title}»${likeBefore}. يمكنك تغييره في أي وقت.`,
            `The team has started with "${chosen.title}"${likeBefore}. You can change it at any time.`,
          ),
    selectionMode: "single",
    allowManual: true,
    category: "design",
    blocking: waits,
    designOptions: inShownOrder(ranked.map((r) => r.option), [chosen.title]),
    appliedChoice: waits ? null : chosen.title,
    ownerGate: "none",
    replaces: before?.id,
    ...(goesOnWith ? { lookOf: firstRoundOf(goesOnWith) } : {}),
  });
  db.updateDecisionUiSpec(decision.id, buildDecisionUiSpec(decision, db.getLocale()));
  if (before) replaceQuestion(db, before, decision);
  // Whoever still rests for an earlier round waits for this one.
  for (const round of rounds) {
    for (const waiting of tasksPutOffFor(db, input.projectId, round.id)) restOn(db, waiting, { questionId: decision.id, retryAt: null });
  }
  db.logActivity({
    projectId: input.projectId,
    taskId: task?.id ?? null,
    actorSeatId: "seat_gm",
    kind: "design_proposed",
    summary: waits
      ? say(`سؤال لك عن الشكل: ${input.prompt}`, `A question for you about the look: ${input.prompt}`)
      : say(`اختار الفريق الشكل «${chosen.title}»: ${input.prompt}`, `The team chose the look "${chosen.title}": ${input.prompt}`),
  });

  let restingTaskId: string | null = null;
  if (waits) {
    if (task && task.stage !== "done" && !isExplicitlyStoppedTask(task)) {
      const other = stillToChoose(db, decision);
      restingTaskId = (await restForLook(room, db, task, other && isOnHold(db, other) ? other.id : decision.id))?.id ?? null;
    }
    callOwner(room, db, decision, {
      kind: "decision",
      reason: say("اختر الشكل الذي يعجبك قبل أن نبنيه.", "Choose the look you like before we build it."),
    });
  } else {
    await handLookToTasks(room, db, decision, lookToBuild({ card: decision, by: "team", option: chosen, words: null, earlier: [] }));
  }
  publishSnapshot(room, db);
  return { refusal: null, decision, proceedWith: chosen.title, waitsForOwner: waits, restingTaskId };
}

/**
 * His choice, or his own words, reach the agents and the manager, and what rested for it goes on. His newest answer
 * holds, on whichever round he gives it: a later question about the same matter asks him nothing any more.
 */
export async function applyDesignChoice(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  card: DecisionCard,
  words: string | null,
  isAnotherAnswer: boolean,
): Promise<boolean> {
  const { projectId } = card;
  if (!projectId) return false;
  const others = roundsOf(db, card).filter((round) => round.id !== card.id && !isAnswerOnItsWay(db, round));
  const later = others.filter((round) => round.status === "open" && round.createdAt >= card.createdAt);
  /** Other pictures of the same screen that he wanted to answer later. Now he has chosen. */
  const putOff = others.filter((round) => isOnHold(db, round) && tasksPutOffFor(db, projectId, round.id).length > 0);
  const appliedChoice = [...later, card].find((round) => round.appliedChoice)?.appliedChoice ?? null;
  const isBuiltAlready = appliedChoice !== null && card.selectedChoices[0] === appliedChoice;
  if (isBuiltAlready && !words && !isAnotherAnswer && later.length + putOff.length === 0) return false;
  const answer = lookOn(db, { ...card, appliedChoice }, words);
  for (const round of [...later, ...putOff]) {
    for (const task of tasksPutOffFor(db, projectId, round.id)) restOn(db, task, { questionId: card.id, retryAt: null });
  }
  for (const round of later) replaceQuestion(db, round, null);
  const closed = later.length > 0 ? `Taken back, because this answer is newer: ${later.map((round) => `${round.prompt} (${round.id})`).join(", ")}.` : "";
  if (answer.by === "words" && answer.words) return passOnHisWords(room, db, answer, closed);
  const look = lookToBuild(answer);
  const asker = card.taskId ? db.getTask(card.taskId) : null;
  const isFinished = asker?.stage === "review" || asker?.stage === "done";
  // Its page stands in another look, and no agent is there to hear of it.
  const hasOldLook = isFinished && (isAnotherAnswer || (appliedChoice !== null && !isBuiltAlready));
  if (hasOldLook) dropOlderAnswers(db, card, asker!.id);
  const isBuiltAnew =
    hasOldLook &&
    (await requestTaskChanges(room, db, asker!.id, look, { actor: "owner", isNewLook: true }).then(
      () => true,
      () => false,
    ));
  const resting = await handLookToTasks(room, db, isBuiltAnew ? { ...card, taskId: null } : card, look);
  await tellOtherScreens(room, db, card, followNow(answer), resting);
  const told = await tellProjectGm(
    room,
    db,
    projectId,
    [
      `[DESIGN CHOICE & TASTE UPDATE] Question: ${card.prompt}`,
      look,
      closed,
      appliedChoice && !isBuiltAlready ? `Until now the work followed "${appliedChoice}". What was built in that look has to follow his choice.` : "",
      isBuiltAnew
        ? `Its page was finished in another look, so task ${asker!.id} goes back by itself to be built in this one.`
        : isFinished && !isBuiltAlready
          ? askerIsFinished(asker!)
          : "",
      finishedMeanwhile(db, answer),
      resting.length > 0 ? `These tasks go on by themselves now, and their agents know the choice: ${resting.join(", ")}.` : "",
      restsStill(db, card),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  if (resting.length > 0) await kickAutoSwarmQueue(room, db, projectId);
  return told;
}

/**
 * Whether his own words choose an option or want others, nobody guesses here: they go, with all options in the
 * order he saw, to the agent of the task that asked and to the manager. Only that task goes on by itself and makes
 * new ones if he wants them. The others rest for the next question, or until the manager or the time lets them go on.
 */
async function passOnHisWords(room: RoomPluginApi, db: ExecutiveCenterDb, answer: ProjectLook, closed: string): Promise<boolean> {
  const { card } = answer;
  const projectId = card.projectId!;
  restForOther(db, card);
  const resting = tasksPutOffFor(db, projectId, card.id);
  const asker = card.taskId ? db.getTask(card.taskId) : resting.length === 1 ? resting[0]! : null;
  const others = resting.filter((task) => task.id !== asker?.id);
  for (const task of others) restOn(db, task, { retryAt: Date.now() + DESIGN_WAITS_MS });
  const goesOn = resting.find((task) => task.id === asker?.id) ?? null;
  if (goesOn) restOn(db, goesOn, null);
  const text = `The owner has answered in his own words (${card.prompt}).\n${describeLook(answer)}\n${buildAfterHisWords()}`;
  const isFinished = asker?.stage === "review" || asker?.stage === "done";
  if (asker && !isFinished) await giveToTask(room, db, card, asker.id, text);
  await tellOtherScreens(room, db, card, followNow(answer), resting.map((task) => task.id));
  const told = await tellProjectGm(
    room,
    db,
    projectId,
    [
      `[DESIGN CHOICE & TASTE UPDATE] Question: ${card.prompt}`,
      describeLook(answer),
      closed,
      planAfterHisWords(answer, others.map((task) => task.id)),
      goesOn ? `Task ${goesOn.id} goes on by itself now, and its agent has his words.` : restsStill(db, card),
      isFinished ? askerIsFinished(asker!) : asker ? "" : `This question named no task, ${NOBODY_WORKS_ON_IT}`,
      finishedMeanwhile(db, answer),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  if (goesOn) await kickAutoSwarmQueue(room, db, projectId);
  return told;
}

/** Only the projects of a night go on without him. */
/** The owner has not chosen in time, or he sleeps: the recommended look is built, and he can still choose another. */
export async function goOnWithDesigns(room: RoomPluginApi, db: ExecutiveCenterDb, now = Date.now()): Promise<number> {
  const say = sayInBoardLanguage(db);
  let moved = 0;
  for (const { id } of db.listOpenDecisions()) {
    // As it is now: the ones before it took their time.
    const card = db.getDecision(id);
    if (!card || card.status !== "open" || card.category !== "design" || !card.blocking || !card.projectId) continue;
    const project = db.getProject(card.projectId);
    if (!project || project.pausedByOwner || project.status !== "active") continue;
    // What he has put off waits until the time he has named, also at night, and then its 2 hours begin.
    const askedAgainAt = db.readPostponed().find((m) => m.key === heldKey.answer(card.id))?.until ?? 0;
    const isNight = Boolean(db.getNightOf(project.projectId));
    if (now < askedAgainAt || (!isNight && now - Math.max(card.createdAt, askedAgainAt) < DESIGN_WAITS_MS)) continue;
    const rounds = roundsOf(db, card);
    if (choosesLater(db, rounds) || rounds.some((round) => isAnswerOnItsWay(db, round))) continue;
    const option = optionOf(card, card.recommendedChoices[0]) ?? card.designOptions[0];
    if (!option) continue;
    db.goOnWithChoice(
      card.id,
      option.title,
      isNight
        ? say(
            `بدأ الفريق بـ«${option.title}» حتى لا يتوقف العمل ليلًا. اختر غيره إن أردت.`,
            `The team started with "${option.title}", so that the work goes on at night. Choose another one if you like.`,
          )
        : say(
            `بدأ الفريق بـ«${option.title}» بعد انتظار ساعتين. اختر غيره إن أردت.`,
            `The team started with "${option.title}" after waiting for 2 hours. Choose another one if you like.`,
          ),
    );
    moved += 1;
    const choice: ProjectLook = { card, by: "team", option, words: null, earlier: [] };
    const look = lookToBuild(choice);
    const resting = await handLookToTasks(room, db, card, look);
    await tellOtherScreens(room, db, card, followNow(choice), resting);
    await tellProjectGm(
      room,
      db,
      card.projectId,
      [
        `[DESIGN GOES ON] The owner has not chosen yet (${card.prompt}), so the work goes on with the recommended option. Do not ask again.`,
        look,
        finishedMeanwhile(db, choice),
        resting.length > 0 ? `These tasks go on by themselves now, and their agents know it: ${resting.join(", ")}.` : "",
        restsStill(db, card),
      ]
        .filter(Boolean)
        .join("\n"),
    );
    if (resting.length > 0) await kickAutoSwarmQueue(room, db, card.projectId);
  }
  if (moved > 0) publishSnapshot(room, db);
  return moved;
}
