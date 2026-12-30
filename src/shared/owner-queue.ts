import {
  classifyBlockedTaskHandling,
  decisionWaitsForOwner,
  detectHoldOrIncompleteEvidence,
  isAskedNow,
  isBeingRewritten,
  obstacleWaitsForOwner,
  sameText,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type PendingInteractionSummary,
  type SignInNeeded,
  type SubtaskItem,
  type TakeoverSession,
  type TaskItem,
} from "./ui-model";
import { classifyOwnerBusinessGate, gateOfReason, isHeldByOwner, type ConfirmedMatter } from "./governance-policy";
import { heldKey } from "./held-action";
import { isolated } from "./isolated";
import { classifyOwnerAnswerIntent, isPlainRefusal, refuses, withoutPutOff } from "./owner-answer-intent";
import { findOwnerGate } from "./owner-gates";
import { answerInWords, quotedInReason, saidNo } from "./owner-meaning";
import { putOffForOwner, readWaiters, restsUntilAnswer, standsForObstacle, tasksInQuestion } from "./owner-waits";
import { arabic } from "./arabic";

type Asked =
  /** An agent stands still in the middle of its work: it wants to use a tool, or asks something. */
  | { kind: "interaction"; interaction: PendingInteractionSummary }
  | { kind: "takeover"; session: TakeoverSession }
  | { kind: "escalation"; esc: EscalationItem }
  | { kind: "decision"; card: DecisionCard }
  /** Finished work. `held`: it did not pass its check or something is missing, so it is not offered as ready. */
  | { kind: "review"; task: TaskItem; held: boolean }
  | { kind: "blocked"; task: TaskItem }
  /** Work of his own, or steps of his inside a task of the team. */
  | { kind: "own_step"; task: TaskItem; steps: SubtaskItem[] }
  /** Work the manager put off until the owner says something, without a question that asks him, or that only he starts. */
  | { kind: "put_off"; task: TaskItem }
  /** He is signed out somewhere, and nobody else can sign him in. */
  | { kind: "sign_in"; signIn: SignInNeeded };

export type OwnerQueueKind = Asked["kind"];

export type OwnerQueueItem = Asked & {
  /** The same for the same matter on every newer board. */
  key: string;
  id: string;
  projectId: string | null;
  taskId: string | null;
  since: number;
  /** Tasks that stand still until the owner acts. */
  holds: number;
};

type Board = Pick<
  BoardSnapshot,
  | "projects"
  | "tasks"
  | "subtasks"
  | "evidence"
  | "decisions"
  | "escalations"
  | "pendingInteractions"
  | "takeoverSessions"
  | "heldActions"
  | "postponed"
  | "signIns"
> &
  Partial<Pick<BoardSnapshot, "activity">>;

/**
 * Not his now. `postponed`: he wants to see it again at `until`. `his_answer`: it rests because he
 * said so, until he takes it up again. `rewriting`: its manager writes the question again for him.
 * `answer`: the key of the decision it rests on, where he can still answer that otherwise.
 */
export type LaterItem = OwnerQueueItem & { why: "postponed" | "his_answer" | "rewriting"; until: number | null; answer?: string };

export type PastDecision = {
  key: string;
  projectId: string | null;
  taskId: string | null;
  at: number;
} & (
  | { kind: "question"; card: DecisionCard }
  | { kind: "obstacle"; esc: EscalationItem }
  /** An agent asked in the middle of its work, and he pressed one of its buttons. */
  | { kind: "permission"; allowed: "once" | "chat" | "always" | "no" }
);

export type OwnerQueue = {
  /** What waits for the owner, the matter that holds up most work first. */
  waiting: OwnerQueueItem[];
  /** The latest decisions he can still change, newest first: those of the team, and his own answers. */
  decided: Array<Extract<OwnerQueueItem, { kind: "decision" }>>;
  /** What he decided about money, publishing, keys, the law or a permission: told, and changed by no press. Newest first. */
  past: PastDecision[];
  /** What he has put off himself, the latest first. It is not waiting for him, so no number counts it. */
  later: LaterItem[];
};

const DAY_MS = 24 * 60 * 60_000;
export const CHANGEABLE_FOR_MS = 3 * DAY_MS;
const MOST_DECIDED = 10;

/** A choice between looks he can see. */
export function isDesignQuestion(card: Pick<DecisionCard, "designOptions">): boolean {
  return card.designOptions.filter((o) => o.previewPath).length >= 2;
}

/** What two spellings of a name have in common: "Meridan.exe" is the program of "Meridian". */
const soundOf = (name: string) => name.toLowerCase().replace(/\.(?:exe|app|lnk)$/, "").replace(/[aeiou]|[^\p{L}\p{N}]/gu, "");

/**
 * What an agent wants with his computer, from his side. Its own words tell how to press through the windows
 * of Cloudroom, so they are no title.
 */
export function computerUseTitle(program: string | null, projectName: string, ar: boolean): string {
  const name = program?.trim().replace(/\.(?:exe|app|lnk)$/i, "") ?? "";
  if (!name) return ar ? arabic`يريد الفريق استعمال جهازك` : "The team wants to use your computer";
  const words = name.split(/[\s_-]+/);
  const own = soundOf(projectName) !== "" && words.some((_, i) => soundOf(words.slice(0, i + 1).join("")) === soundOf(projectName));
  if (own) return ar ? arabic`يريد الفريق تجربة ${isolated(projectName)} على جهازك` : `The team wants to try ${isolated(projectName)} on your computer`;
  return ar ? arabic`يريد الفريق استعمال ${isolated(name)} على جهازك` : `The team wants to use ${isolated(name)} on your computer`;
}

/** The server's line about a request to use his computer, in its parts. The name of the tool in it tells him nothing. */
export function computerRequest(detail: string): { app: string | null; purpose: string } {
  const [, app = "", purpose = ""] = /^App: (.*?)(?: · Tool: .*?)?(?: · Purpose: (.*))?$/s.exec(detail) ?? [];
  return { app: app === "desktop app" ? null : app || null, purpose };
}

/** "Wait for the free quota": it only waits, which the words for a stop do not cover. */
const ONLY_WAITS = /^\s*(?:\d+[.)]\s*)?(?:(?:ال)?انتظ|ننتظر|wait(?:ing)?(?!\p{L}))/iu;

/** He declined it, put it off or waits. What he pressed or said tells it, and not what he was asked. */
function setNothingOff({ selectedChoices, manualAnswer, pressed, stopsWork }: DecisionCard): boolean {
  if (pressed) return saidNo(pressed);
  const rests = (words: string, written: boolean) =>
    (stopsWork?.includes(words) ?? false) ||
    classifyOwnerAnswerIntent(words, "gate", written) === "hold" ||
    (ONLY_WAITS.test(words) && findOwnerGate(words, "answer") === "none");
  const own = manualAnswer?.trim();
  // His own words are read behind his choice: "No" and "I am away" is still a no.
  return selectedChoices.every((choice) => rests(choice, false)) && (own ? rests([...selectedChoices, own].join(". "), true) : selectedChoices.length > 0);
}

/** What was bought, published or signed is not taken back by another answer. */
const isFinal = (card: DecisionCard): boolean =>
  (card.category === "approval" || (card.ownerGate ?? "none") !== "none") && !setNothingOff(card);

/** `rests`: something waits because he said so. As long as it does, that answer is not history. */
const canStillChange = (card: DecisionCard, now: number, rests: boolean): boolean =>
  card.status === "answered" && !isFinal(card) && (rests || (card.projectId !== null && now - (card.answeredAt ?? 0) < CHANGEABLE_FOR_MS));

/** The first question about this screen or part. Its next rounds name it, whatever their wording. */
export const firstRoundOf = (card: Pick<DecisionCard, "id" | "lookOf">): string => card.lookOf ?? card.id;

/**
 * He pressed that it waits, and no work shows it: the question belongs to none, or the work of a look waits for other
 * work first. The board asks its own questions again by itself, and a question that was asked once more is answered there.
 */
function waitsUnseen(card: DecisionCard, board: Pick<Board, "decisions" | "projects" | "tasks">): boolean {
  const isLook = card.designOptions.length > 0;
  if (card.status !== "answered" || card.pressed?.meant !== "wait" || (card.askedByBoard && !isLook)) return false;
  const task = card.taskId ? board.tasks.find((t) => t.id === card.taskId) : null;
  if (task !== null && !(isLook && task?.stage === "backlog" && task.startWait?.code === "waiting_tasks")) return false;
  return (
    board.projects.every((p) => p.projectId !== card.projectId || p.status !== "completed") &&
    !board.decisions.some(
      (d) =>
        d.projectId === card.projectId &&
        ((d.createdAt > card.answeredAt! && sameText(d.prompt, card.prompt)) || (isLook && firstRoundOf(d) === firstRoundOf(card) && (d.answeredAt ?? 0) > card.answeredAt!)),
    )
  );
}

/** How the record of the board begins when he has answered the request of an agent, in both languages. */
const PRESSED = [
  ["once", /^(?:Allowed once|سُمح مرة واحدة)/],
  ["chat", /^(?:(?:Computer use )?allowed for the session|سُمح للجلسة)/i],
  ["always", /^(?:Computer use always allowed|سُمح دائمًا)/],
  ["no", /^(?:Refused|رُفض)/],
] as const;

/** The question on whose answer this work rests: it waits for it, or its reason quotes what he said there. */
function restsOnAnswer(task: TaskItem, decisions: readonly DecisionCard[]): string | null {
  if (!isHeldByOwner(task)) return task.startWait?.questionId ?? null;
  const quoting = decisions.filter(
    (d) =>
      d.taskId === task.id &&
      d.status === "answered" &&
      setNothingOff(d) &&
      [true, false].some((ar) => {
        const said = quotedInReason(answerInWords(d, ar));
        return said !== "" && [`«${said}»`, `"${said}"`].some((quote) => task.blockedReason.includes(quote));
      }),
  );
  return quoting.sort((a, b) => b.answeredAt! - a.answeredAt!)[0]?.id ?? null;
}

function pastDecisions(board: Board, resting: ReadonlySet<string>): PastDecision[] {
  const answered = board.decisions.filter((d) => d.status === "answered");
  return [
    ...answered.flatMap((card): PastDecision[] =>
      isFinal(card) && !resting.has(card.id)
        ? [{ kind: "question", card, key: heldKey.answer(card.id), projectId: card.projectId, taskId: card.taskId, at: card.answeredAt ?? 0 }]
        : [],
    ),
    ...board.escalations.flatMap((esc): PastDecision[] => {
      if (esc.level !== "resolved" || esc.resolvedBy !== "owner" || esc.pressed?.meant === "wait" || (esc.ownerGate ?? gateOfReason(esc.whyHumanNeeded) ?? "none") === "none") return [];
      // His answer to a question about the task settles what it is stuck on, and is told already.
      if (answered.some((d) => d.taskId === esc.taskId && (d.answeredAt ?? 0) >= esc.createdAt)) return [];
      return [{ kind: "obstacle", esc, key: heldKey.solution(esc.id), projectId: esc.projectId, taskId: esc.taskId, at: esc.levelEnteredAt }];
    }),
    ...(board.activity ?? []).flatMap(({ id, projectId, taskId, kind, summary, createdAt }): PastDecision[] => {
      const [allowed] = (kind === "interaction_resolved" && PRESSED.find(([, says]) => says.test(summary))) || [];
      return allowed ? [{ kind: "permission", allowed, key: id, projectId, taskId, at: createdAt }] : [];
    }),
  ];
}

/**
 * Everything the owner has to look at, once. Every number, card and notice about it comes from
 * here, so they always agree. A task stands in it once, with the most direct way to let it go on.
 */
export function ownerQueue(board: Board, projectId: string | null = null, now = Date.now()): OwnerQueue {
  const shown = new Set(
    board.projects.filter((p) => (projectId ? p.projectId === projectId : !p.hidden)).map((p) => p.projectId),
  );
  // A matter of no project belongs to the whole board.
  const inScope = (id: string | null) => (id ? shown.has(id) : projectId === null);
  const projects = new Map(board.projects.map((p) => [p.projectId, p]));
  /** Nothing starts there, whatever he presses, so work that only has to start is not asked about. What he has put off stays in its fold. */
  const rests = (id: string) => projects.get(id)?.pausedByOwner || projects.get(id)?.status === "paused";
  /** The given tasks and everything that waits for them. Read once: the queue asks for each of its matters. */
  const withBehind = readWaiters(board.tasks);
  /** The task itself stands still too, unless its work is finished. */
  const heldBy = (taskId: string | null) => (taskId ? withBehind([taskId]).size : 0);
  /** His own open steps of each task, in their order. */
  const ownSteps = new Map<string, SubtaskItem[]>();
  for (const step of board.subtasks.filter((s) => s.ownerKind === "human" && s.status !== "done").sort((a, b) => a.orderIndex - b.orderIndex)) {
    ownSteps.set(step.taskId, [...(ownSteps.get(step.taskId) ?? []), step]);
  }
  const stepsIn = (taskId: string) => ownSteps.get(taskId) ?? [];

  const postponed = new Map((board.postponed ?? []).flatMap((m) => (m.until > now ? [[m.key, m] as const] : [])));

  const waiting: OwnerQueueItem[] = [];
  const decided: OwnerQueue["decided"] = [];
  const later: LaterItem[] = [];
  const taken = new Set<string>();
  const withManagers = new Set<string>();
  const inQuestion = tasksInQuestion(board.decisions, board.tasks);
  /** The questions on whose answers something rests. */
  const resting = new Set([
    ...putOffForOwner(board.tasks).flatMap(({ startWait }) => (startWait?.questionId && !startWait.retryAt ? [startWait.questionId] : [])),
    ...board.tasks.flatMap((task) => (isHeldByOwner(task) ? (restsOnAnswer(task, board.decisions) ?? []) : [])),
  ]);

  /** Tasks whose agent waits right now for his answer about his computer. */
  const wantComputer = new Set<string | null>();
  for (const interaction of board.pendingInteractions ?? []) {
    if (interaction.category === "computer_use_approval") wantComputer.add(interaction.taskId);
    if (!inScope(interaction.projectId)) continue;
    waiting.push({
      kind: "interaction",
      interaction,
      key: `interaction_${interaction.id}`,
      id: interaction.id,
      projectId: interaction.projectId,
      taskId: interaction.taskId,
      since: interaction.createdAt,
      holds: heldBy(interaction.taskId),
    });
  }

  for (const card of board.decisions) {
    if (!inScope(card.projectId)) continue;
    const item = { kind: "decision", card, key: `decision_${card.id}`, id: card.id, projectId: card.projectId, taskId: card.taskId } as const;
    if (!resting.has(card.id) && waitsUnseen(card, board)) {
      resting.add(card.id);
      // The line is about his answer. Its work, if there is one, says itself what it waits for.
      later.push({ ...item, taskId: null, since: card.answeredAt!, holds: 0, why: "his_answer", until: null });
    }
    if (canStillChange(card, now, resting.has(card.id))) decided.push({ ...item, since: card.answeredAt!, holds: 0 });
    if (isBeingRewritten(card)) later.push({ ...item, since: card.sentBackAt!, holds: 0, why: "rewriting", until: null });
    if (!isAskedNow(card)) continue;
    const holding = decisionWaitsForOwner(card);
    /** What the project needs to know before any work of it may start. */
    const holdsProject = holding && card.projectId !== null && card.category === "requirements";
    // The team can go on without him and still rest one piece of work until he answers.
    const itself = new Set(holding && card.taskId ? [card.taskId] : []);
    for (const task of board.tasks) {
      if (task.stage !== "backlog") continue;
      const waits = holding ? task.startWait?.questionId === card.id : restsUntilAnswer(task.startWait, card.id);
      if (waits || (holdsProject && task.projectId === card.projectId)) itself.add(task.id);
    }
    const held = withBehind(itself);
    // The team has gone on with the look it recommends. For a day he is still asked, because he wants to choose.
    const isHisLook =
      isDesignQuestion(card) &&
      !(card.projectId && projects.get(card.projectId)?.designAutopilot) &&
      now - card.createdAt < DAY_MS;
    if (holding || held.size > 0 || isHisLook) waiting.push({ ...item, since: card.createdAt, holds: held.size });
    else decided.push({ ...item, since: card.createdAt, holds: 0 });
  }

  const about = (
    item: Asked,
    task: Pick<TaskItem, "id" | "projectId">,
    id: string,
    since: number,
    holds: number,
    restsByHisWord = false,
  ) => {
    if (taken.has(task.id) || !inScope(task.projectId)) return;
    taken.add(task.id);
    const entry = { ...item, key: `${item.kind}_${id}`, id, projectId: task.projectId, taskId: task.id, since, holds };
    if (restsByHisWord) later.push({ ...entry, why: "his_answer", until: null });
    else waiting.push(entry);
  };

  /** Tasks with an open request. What was settled since the last look at the sign-ins waits for none. */
  const asking = new Set([
    ...(board.takeoverSessions ?? []).flatMap((s) => (s.status === "waiting_human" ? [s.taskId] : [])),
    ...board.escalations.flatMap((e) => (e.level === "resolved" ? [] : [e.taskId])),
  ]);
  // What he has in his own hands goes on only with the button on its card.
  for (const s of board.takeoverSessions ?? []) if (s.status === "human_active") asking.delete(s.taskId);
  for (const signIn of board.signIns ?? []) {
    const item = { kind: "sign_in", signIn, key: `sign_in_${signIn.id}`, id: signIn.id, since: signIn.since } as const;
    if (signIn.kind === "provider") {
      // It serves all projects, so it stands on the page of none.
      if (projectId !== null) continue;
      const waits = signIn.stopsAll ? board.tasks.filter((t) => inScope(t.projectId) && t.startWait?.code === "provider_wait") : [];
      waiting.push({ ...item, projectId: null, taskId: null, holds: withBehind(waits.map((t) => t.id)).size });
      continue;
    }
    const waits = board.tasks.filter((t) => signIn.taskIds.includes(t.id) && asking.has(t.id) && inScope(t.projectId));
    const [first] = waits;
    if (!first) continue;
    // The sign-in settles their requests, so these are no matters of their own.
    for (const { id } of waits) taken.add(id);
    waiting.push({
      ...item,
      projectId: waits.every((t) => t.projectId === first.projectId) ? first.projectId : null,
      taskId: waits.length === 1 ? first.id : null,
      holds: withBehind(waits.map((t) => t.id)).size,
    });
  }

  for (const session of board.takeoverSessions ?? []) {
    if (session.status !== "waiting_human" && session.status !== "human_active") continue;
    // The request itself stands in the list, and only there can he answer it.
    if (session.kind === "computer_use_grant" && wantComputer.has(session.taskId)) {
      taken.add(session.taskId);
      continue;
    }
    const task = { id: session.taskId, projectId: session.projectId };
    about({ kind: "takeover", session }, task, session.id, session.createdAt, heldBy(session.taskId));
  }
  for (const esc of board.escalations) {
    if (esc.level === "resolved") continue;
    if (!obstacleWaitsForOwner(esc)) {
      withManagers.add(esc.taskId);
      if (isBeingRewritten(esc) && inScope(esc.projectId)) {
        const item = { kind: "escalation", esc, key: `escalation_${esc.id}`, id: esc.id, projectId: esc.projectId, taskId: esc.taskId } as const;
        later.push({ ...item, since: esc.sentBackAt!, holds: 0, why: "rewriting", until: null });
      }
      continue;
    }
    if (inQuestion.has(esc.taskId)) continue;
    const task = { id: esc.taskId, projectId: esc.projectId };
    about({ kind: "escalation", esc }, task, esc.id, esc.levelEnteredAt || esc.updatedAt, heldBy(esc.taskId));
  }
  for (const task of board.tasks) {
    if (task.stage !== "review" || task.reviewLane !== "owner") continue;
    // His own steps come first: the approval would close them undone.
    if (stepsIn(task.id).length > 0) continue;
    const proofs = board.evidence.filter((e) => e.taskId === task.id);
    const { isHold } = detectHoldOrIncompleteEvidence({
      title: task.title,
      criticSummary: task.criticSummary,
      criticVerdict: task.criticVerdict,
      evidenceSummaries: proofs.map((e) => e.summary),
      caveats: proofs.flatMap((e) => e.caveats),
    });
    const held = isHold || task.criticVerdict === "revise";
    about({ kind: "review", task, held }, task, task.id, task.reviewLaneEnteredAt || task.updatedAt, heldBy(task.id) - 1);
  }
  for (const task of board.tasks) {
    if (task.stage === "done") continue;
    const steps = stepsIn(task.id);
    if (steps.length === 0 && (task.ownerKind !== "human" || task.stage === "review")) continue;
    about({ kind: "own_step", task, steps }, task, task.id, task.createdAt, heldBy(task.id));
  }
  for (const task of board.tasks) {
    if (task.stage !== "blocked" || withManagers.has(task.id)) continue;
    const byHisWord = task.blockedKind === "owner_hold";
    if (rests(task.projectId) && !byHisWord && !postponed.has(`blocked_${task.id}`)) continue;
    const project = projects.get(task.projectId);
    if (classifyBlockedTaskHandling({ task, project, subtasks: board.subtasks }) !== "owner_manual") continue;
    if (inQuestion.has(task.id) && !byHisWord) continue;
    about({ kind: "blocked", task }, task, task.id, task.updatedAt, heldBy(task.id), byHisWord);
  }
  // The question it waits for stands in the queue by itself, or comes back once its manager has written it again.
  const asked = new Set(board.decisions.flatMap((d) => (isAskedNow(d) || isBeingRewritten(d) ? [d.id] : [])));
  const answered = new Set(board.decisions.flatMap((d) => (d.status === "answered" ? [d.id] : [])));
  for (const task of putOffForOwner(board.tasks)) {
    const { questionId, retryAt } = task.startWait ?? {};
    if (questionId && asked.has(questionId)) continue;
    // He has said what he had to say, and it goes on by itself at that time.
    if (questionId && retryAt) continue;
    const byHisWord = Boolean(questionId && answered.has(questionId));
    if (rests(task.projectId) && !byHisWord && !postponed.has(`put_off_${task.id}`)) continue;
    about({ kind: "put_off", task }, task, task.id, task.updatedAt, heldBy(task.id), byHisWord);
  }
  // Where he is asked before every task, a project offers him the next one and not all of them at once.
  const offers = new Set<string>();
  for (const task of [...board.tasks].sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt)) {
    if (task.stage !== "backlog" || task.startWait?.code !== "owner_start" || rests(task.projectId) || taken.has(task.id)) continue;
    if (!postponed.has(`put_off_${task.id}`)) {
      if (offers.has(task.projectId)) continue;
      offers.add(task.projectId);
    }
    about({ kind: "put_off", task }, task, task.id, task.updatedAt, heldBy(task.id));
  }

  // Last, so that nothing else about the same task takes the place of what he has just settled.
  const settled = new Set((board.heldActions ?? []).flatMap((a) => (a.state === "failed" ? [] : [a.key])));
  // A question that came in the seconds after he had settled the obstacle.
  const answeredWithObstacle = new Set(
    board.escalations.flatMap((e) => (settled.has(heldKey.solution(e.id)) ? [e.taskId] : [])),
  );
  for (const d of board.decisions) {
    if (answeredWithObstacle.has(d.taskId ?? "") && standsForObstacle(d, board.tasks)) settled.add(heldKey.answer(d.id));
  }
  const stillOpen = waiting.flatMap((item): OwnerQueueItem[] => {
    if (settled.has(item.key) || (item.taskId && settled.has(heldKey.task(item.taskId)))) return [];
    if (item.kind !== "own_step" || item.steps.length === 0) return [item];
    const steps = item.steps.filter((s) => !settled.has(heldKey.step(s.id)));
    return steps.length > 0 || item.task.ownerKind === "human" ? [{ ...item, steps }] : [];
  });

  /** A question that holds somebody up counts even when it names no task. */
  const weight = (item: OwnerQueueItem) =>
    item.kind === "decision" && decisionWaitsForOwner(item.card) ? Math.max(1, item.holds) : item.holds;
  const changeable = decided.filter((item) => !settled.has(item.key)).sort((a, b) => b.since - a.since);
  /** With the way back to his answer, where he can take it. */
  const withAnswer = (item: LaterItem): LaterItem => {
    const questionId = item.why !== "his_answer" ? null : "task" in item ? restsOnAnswer(item.task, board.decisions) : item.id;
    const answer = changeable.find((d) => d.id === questionId)?.key;
    return answer ? { ...item, answer } : item;
  };
  const first = (a: OwnerQueueItem, b: OwnerQueueItem) =>
    Number(b.kind === "interaction") - Number(a.kind === "interaction") || weight(b) - weight(a) || a.since - b.since;
  return {
    waiting: stillOpen.filter((item) => !postponed.has(item.key)).sort(first),
    decided: changeable.filter((item, i) => i < MOST_DECIDED || resting.has(item.id)),
    // After some answers the work rests: he reads them, and starts it again, where that work stands.
    past: pastDecisions(board, new Set(later.flatMap((item) => ("task" in item && item.task.startWait?.questionId) || [])))
      .filter((past) => inScope(past.projectId) && now - past.at < CHANGEABLE_FOR_MS)
      .sort((a, b) => b.at - a.at)
      .slice(0, MOST_DECIDED),
    later: [
      ...later.filter((item) => !settled.has(item.key) && !(item.taskId && settled.has(heldKey.task(item.taskId)))).map(withAnswer),
      ...stillOpen.flatMap((item) => {
        const { since, until } = postponed.get(item.key) ?? {};
        return since && until ? [{ ...item, why: "postponed" as const, since, until }] : [];
      }),
    ].sort((a, b) => b.since - a.since),
  };
}

/** Whether these words name the option: "Pro" stands in "Pro, monthly", not in "Proceed". */
const namesOption = (words: string, label: string): boolean =>
  label !== "" && words.split(label).some((before, i, parts) => i + 1 < parts.length && !/[\p{L}\p{N}]/u.test(before.slice(-1) + parts[i + 1]!.charAt(0)));

/** Every choice that he presses here lets the work rest: somebody has marked it so, or it says so. */
function onlyStops(card: { choices: readonly string[]; stopsWork?: readonly string[] }, answer: string): boolean {
  const lines = answer.split("\n");
  const chosen = card.choices.filter((choice) => lines.some((line) => sameText(line, choice)));
  return chosen.length > 0 && chosen.every((choice) => card.stopsWork?.includes(choice) || refuses(choice));
}

/**
 * The matters that cost money, reach people, need his keys or bind him by law are confirmed once more.
 * The page finds them where the server does: what is stored about a question first, then its words as a
 * question ("report"), with his answer and the order behind it. After a plain no nothing happens, and
 * after a choice that stops the work only what the choice itself says.
 */
export function ownerGateOf(item: OwnerQueueItem, answer = ""): ConfirmedMatter {
  if (isPlainRefusal(answer)) return "none";
  const read = (...asked: string[]) => {
    const agreed = withoutPutOff(answer);
    const gate = findOwnerGate([...asked, agreed].join("\n"), "report");
    return gate === "none" ? findOwnerGate(agreed, "answer") : gate;
  };
  /** What is stored about the question, else its own clear words: somebody may have read it wrongly. */
  const ofQuestion = item.kind !== "decision" ? "none" : (item.card.ownerGate ?? "none") !== "none" ? item.card.ownerGate! : findOwnerGate(item.card.prompt);
  const stops =
    item.kind === "decision" ? onlyStops(item.card, answer) : item.kind === "escalation" && onlyStops(item.esc, answer);
  if (stops) return read();
  switch (item.kind) {
    case "interaction": {
      const { questions, ownerGate } = item.interaction;
      if (questions.length === 0) return ownerGate ?? "none";
      const chosen = questions.flatMap((q) => q.options).filter((o) => namesOption(answer, o.label));
      return read(...questions.map((q) => q.prompt), ...chosen.map((o) => o.description ?? ""));
    }
    case "decision": {
      const { ownerGate, prompt, category } = item.card;
      if (ofQuestion !== "none") return ofQuestion;
      // Somebody has read this question and found that it is none of them; the answer may still be one.
      if (ownerGate) return read();
      const gate = read(prompt);
      return gate === "none" && category === "approval" ? "approval" : gate;
    }
    case "escalation": {
      const { esc } = item;
      const lines = answer.split("\n");
      const orders = esc.researchSolutions.filter((s) => lines.some((line) => sameText(line, s.title))).map((s) => s.executionPlan);
      if (esc.ownerGate && esc.ownerGate !== "none") return esc.ownerGate;
      // As with a question: whoever has read it found none of them, and the answer may still be one.
      return (esc.ownerGate ? undefined : gateOfReason(esc.whyHumanNeeded)) ?? read(esc.plainSummary || esc.obstacleSummary, esc.whyHumanNeeded, ...orders);
    }
    case "review":
    case "blocked":
    case "put_off": {
      // His yes lets this work go on or go out.
      const { category } = classifyOwnerBusinessGate(item.task);
      return category === "none" ? read() : category;
    }
    default:
      return "none";
  }
}
