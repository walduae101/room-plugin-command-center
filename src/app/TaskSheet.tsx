import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { heldKey } from "../shared/held-action";
import { isolated } from "../shared/isolated";
import { ownerQueue, type OwnerQueueItem } from "../shared/owner-queue";
import {
  classifyBlockedTaskHandling,
  detectHoldOrIncompleteEvidence,
  getUnmetDependencies,
  ownerTime,
  ownName,
  resolveSeatRoleKey,
  resolveTextDir,
  taskName,
  type AgentSeat,
  type ApprovalSource,
  type BoardLocale,
  type BoardSnapshot,
  type EscalationItem,
  type EvidenceItem,
  type PipelineTemplate,
  type ProjectProfile,
  type SubtaskItem,
  type TaskItem,
} from "../shared/ui-model";
import { AgentRoleIcon } from "./AgentRoleIcon";
import { ApprovalEvidenceView } from "./ApprovalEvidenceView";
import { useAtWork } from "./ChatRoom";
import { lastWish } from "./his-wish";
import type { OwnerText } from "./owner-errors";
import { OwnerMatters } from "./OwnerMatters";
import { ProjectAvatar } from "./ProjectAvatar";
import { aboutWork, managerIsBack, restsForHim, restsWithoutHim, waitsForWhat, whyNotYet, workState } from "./project-work";
import { ReviewFoot, startMatter, useReply, wantedChange } from "./ReviewFoot";
import { startTask, STARTS_LATER } from "./StartWait";
import { useBoardUi } from "./store";
import { TaskOptions } from "./TaskOptions";
import { TaskTechnical } from "./TaskTechnical";
import { agoText, countOf, shortened, OwnDir, ThreeLines } from "./ui";
import { plainGoal, plainSentences, whatChanged } from "./what-changed";
import { stepName, stepNow, whyNotIn } from "./work-steps";
import { arabic } from "../shared/arabic";

/** Who approved finished work. Nothing proves that the owner himself clicked, so no text says it. */
const APPROVED_BY: Record<ApprovalSource, OwnerText | null> = {
  none: null,
  auto_critic: { ar: arabic`اعتمده الفحص الآلي للفريق`, en: "approved by the team's automatic check" },
  gm_project: { ar: arabic`اعتمده مدير المشروع`, en: "approved by the project's manager" },
  gm_executive: { ar: arabic`اعتمده المدير التنفيذي`, en: "approved by the executive manager" },
  local_call: { ar: arabic`اعتُمد من جهازك`, en: "approved from your computer" },
};

/** He has pressed it, and it is on its way. */
const PRESSED: Partial<Record<string, OwnerText>> = {
  approve: { ar: arabic`اعتمدته`, en: "You approved it" },
  changes: { ar: arabic`طلبت تعديلاً`, en: "You asked for changes" },
  to_manager: { ar: arabic`تركتَ القرار للمدير`, en: "You left it to the manager" },
  delete_task: { ar: arabic`حذفته`, en: "You deleted it" },
};

/** These cards carry the name of the work themselves. The others ask something about it. */
const NAMES_THE_WORK: readonly OwnerQueueItem["kind"][] = ["escalation", "own_step", "blocked", "put_off"];

/** So many steps say where the work is. The others open on request. */
const STEPS = 5;

/** The board carries tasks without their long texts, and an older finished one only as a short row. */
function withFullTexts(task: TaskItem, full: TaskItem | null | undefined): TaskItem {
  if (full?.id !== task.id) return task;
  if (task.stage === "done" && full.stage === "done") return full;
  const { description, handoffPackets } = full;
  return { ...task, description, handoffPackets };
}

/** "Done." alone says nothing: so many sentences belong together that they say something. */
const firstWords = (sentences: readonly string[]): number =>
  sentences.findIndex((_, i) => sentences.slice(0, i + 1).join(" ").length >= 40) + 1 || sentences.length;

type Step = { id: string; name: string; state: "done" | "now" | "later" };

function Steps({ steps, locale }: { steps: readonly Step[]; locale: BoardLocale }) {
  const ar = locale === "ar";
  const [all, setAll] = useState(false);
  const at = Math.max(0, steps.findIndex((step) => step.state !== "done"));
  const from = Math.min(Math.max(0, at - 1), Math.max(0, steps.length - STEPS));
  const says: Record<Step["state"], string> = {
    done: ar ? arabic`تم` : "Done",
    now: ar ? arabic`الآن` : "Now",
    later: ar ? arabic`بعد ذلك` : "Later",
  };
  return (
    <section className="cc-ev-block" aria-label={ar ? arabic`خطوات العمل` : "The steps of this work"}>
      <span className="cc-form-label">{ar ? arabic`الخطوات` : "Steps"}</span>
      <ol className="cc-work-steps">
        {(all ? steps : steps.slice(from, from + STEPS)).map(({ id, name, state }) => (
          <li key={id} className={`cc-work-step cc-work-step-${state}`} aria-current={state === "now" ? "step" : undefined}>
            <span className="cc-work-step-name" dir={resolveTextDir(name, locale)}>
              {name}
            </span>
            <span className="cc-work-step-state">{says[state]}</span>
          </li>
        ))}
      </ol>
      {steps.length > STEPS ? (
        <div className="cc-ev-ways">
          <button type="button" className="cc-quiet-btn" aria-expanded={all} onClick={() => setAll((was) => !was)}>
            {all
              ? ar ? arabic`أقل` : "Less"
              : ar
                ? arabic`كل الخطوات: ${countOf(steps.length, ar, { one: arabic`خطوة`, two: arabic`خطوتان`, few: arabic`خطوات`, many: arabic`خطوة`, en: ["", ""] })}`
                : `All ${steps.length} steps`}
          </button>
        </div>
      ) : null}
    </section>
  );
}

type TaskDetailsProps = {
  task: TaskItem;
  project?: ProjectProfile | null;
  seat: AgentSeat | null;
  subtasks: readonly SubtaskItem[];
  evidence: readonly EvidenceItem[];
  pipeline: PipelineTemplate | null;
  escalation?: EscalationItem | null;
  locale: BoardLocale;
  /** Only where it lies over the page. */
  onClose?: () => void;
  onOpenChat?: (projectId: string, seatId: string) => void;
};

/**
 * One piece of work: what it is for, where it stands and whether he has to do something, how the result looks,
 * what changed, how to try it and what is still open. What he does most keeps its place under it, the rest of it
 * opens on request, and what the team wrote for itself stands in the last fold.
 */
export function TaskDetails({
  task: boardTask,
  project = null,
  seat,
  subtasks: boardSubtasks,
  evidence: boardEvidence,
  pipeline,
  escalation = null,
  locale,
  onClose,
  onOpenChat,
}: TaskDetailsProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot } = useBoardUi();
  const ar = locale === "ar";
  const taskId = boardTask.id;
  const page = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const [reply, setReply] = useReply(taskId);
  const [full, setFull] = useState<{
    evidence: readonly EvidenceItem[] | null;
    task: TaskItem | null;
    subtasks: readonly SubtaskItem[];
  } | null>(null);
  /** He started one of his 5 matters from the technical details: he is asked once more under them. */
  const [wanted, setWanted] = useState<{ force: boolean } | null>(null);
  /** He asked for the result once more after it did not come. */
  const [attempt, setAttempt] = useState(0);

  const evidenceSig = boardEvidence
    .map((e) => `${e.id}:${e.attachments?.length ?? 0}:${e.highlights?.length ?? 0}:${e.caveats?.length ?? 0}`)
    .join("|");
  useEffect(() => {
    let cancelled = false;
    void rpc
      .call("getTaskEvidenceDetails", { taskId })
      .then((res) => {
        if (cancelled || !Array.isArray(res.evidence)) return;
        setFull({ evidence: res.evidence, task: res.task ?? null, subtasks: res.subtasks ?? [] });
      })
      .catch(() => {
        // What was loaded before lacks the new evidence; the short list of the board has it.
        if (!cancelled) setFull((was) => was && { ...was, evidence: null });
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, boardTask.stage, boardTask.currentStepIndex, evidenceSig, attempt, rpc]);

  const task = withFullTexts(boardTask, full?.task);
  const subtasks = boardSubtasks.length > 0 ? boardSubtasks : full?.subtasks ?? boardSubtasks;
  const evidence = full?.evidence ?? boardEvidence;

  /** What he can settle about this work, also when he has put it off. */
  const { matters, asks } = useMemo(() => {
    const queue = ownerQueue(snapshot, boardTask.projectId);
    const own = (item: OwnerQueueItem) => item.taskId === taskId;
    const putOff = queue.later.filter((item) => own(item) && item.why !== "rewriting");
    return { matters: [...queue.waiting.filter(own), ...putOff], asks: restsForHim(snapshot, queue) };
  }, [snapshot, taskId, boardTask.projectId]);
  const review = matters.find((matter): matter is Extract<OwnerQueueItem, { kind: "review" }> => matter.kind === "review") ?? null;
  const cards = matters.filter((matter) => matter.kind !== "review");
  const asksAbout = (...kinds: OwnerQueueItem["kind"][]) => cards.some(({ kind }) => kinds.includes(kind));
  const pressed = snapshot.heldActions?.find(
    ({ key, state }) => state !== "failed" && (key === heldKey.review(taskId) || key === heldKey.task(taskId)),
  )?.kind;
  const said = pressed && PRESSED[pressed];
  /** From the moment he sends the work back until it is finished again. The board knows of it before the details do. */
  const wish = pressed === "changes" ? wantedChange(reply, locale) : lastWish(task, [...evidence, ...boardEvidence]);

  const managerAtWork = useAtWork()(project?.gmThreadId);
  const isAgents = task.ownerKind === "agent";
  const isResult = task.stage === "review" || task.stage === "done";
  /** Who has to act on work that stands still. */
  const handling =
    task.stage !== "blocked"
      ? null
      : escalation !== null && escalation.level !== "human"
        ? "gm_recovering"
        : classifyBlockedTaskHandling({ task, project, subtasks: snapshot.subtasks });
  const rests = task.stage === "blocked" || task.stage === "backlog";
  const waitsForOther = getUnmetDependencies(task, new Map(snapshot.tasks.map((t) => [t.id, t]))).length > 0;
  const start =
    !isAgents || said || asksAbout("decision", "escalation", "blocked", "takeover", "put_off")
      ? null
      : task.stage === "backlog" && !waitsForOther
        ? {
            label: ar ? arabic`ابدأ الآن` : "Start now",
            force: false,
            ...(task.startWait?.code !== "held"
              ? {}
              : waitsForWhat(task, ar)
                ? { note: ar ? arabic`يبدأ دون أن ينتظر ما ذُكر أعلاه` : "It does not wait for what stands above" }
                : { note: ar ? arabic`يبدأ دون أن ينتظر المدير` : "It does not wait for the manager" }),
          }
        : handling === "owner_manual"
          ? { label: ar ? arabic`جرّب مرة أخرى` : "Try again", force: true }
          : null;

  const now = Date.now();
  const state = said
    ? { text: said[locale], tone: pressed === "approve" ? "done" : "resting" }
    : workState(task, snapshot, project ?? NO_PROJECT, asks, ar, managerAtWork);

  /** What the team calls its steps is often written for itself. Those stand with the technical details. */
  const ownSteps = subtasks.flatMap(({ id, title, status }): Step[] => {
    const name = plainGoal(title, ar);
    return name ? [{ id, name, state: status === "done" ? "done" : status === "doing" ? "now" : "later" }] : [];
  });
  const steps: readonly Step[] = isResult
    ? []
    : ownSteps.length > 0
      ? ownSteps
      : task.stage === "doing" && pipeline
        ? pipeline.steps.map((step, i) => ({
            id: String(i),
            name: stepName(step, ar),
            state: i < task.currentStepIndex ? "done" : i === task.currentStepIndex ? "now" : "later",
          }))
        : [];

  /** What happens now, or why nothing does, in one sentence. A card says it itself. */
  const says = (): string | null => {
    if (said || cards.length > 0) return null;
    if (task.stage === "doing") {
      const doing = ownSteps.find((step) => step.state === "now");
      return doing ? (ar ? arabic`الآن: ${isolated(doing.name)}` : `Now: ${isolated(doing.name)}`) : stepNow(pipeline?.steps[task.currentStepIndex] ?? null, ar);
    }
    if (task.stage === "backlog") return whyNotYet(task, snapshot, ar) ?? STARTS_LATER[locale];
    if (task.stage === "review" && !review) {
      return managerAtWork
        ? ar ? arabic`أنهى الفريق هذا العمل، ويراجعه المدير قبل أن يصلك.` : "The team has finished this work. The manager checks it before it reaches you."
        : ar ? arabic`أنهى الفريق هذا العمل، وينتظر مراجعة المدير قبل أن يصلك.` : "The team has finished this work. It waits for the manager's review before it reaches you.";
    }
    if (task.stage === "done") return whyNotIn(task, ar);
    if (task.stage !== "blocked") return null;
    if (handling === "gm_recovering") {
      return managerAtWork
        ? ar ? arabic`توقف هذا العمل، والمدير يحلّ ما أوقفه. لا يلزمك شيء الآن.` : "This work has stopped, and the manager is solving what stopped it. You need not do anything now."
        : ar ? arabic`توقف هذا العمل، وينتظر أن يحلّ المدير ما أوقفه. لا يلزمك شيء الآن.` : "This work has stopped and waits for the manager to solve what stopped it. You need not do anything now.";
    }
    if (waitsForOther) return whyNotYet(task, snapshot, ar);
    return (
      waitsForWhat(task, ar) ??
      plainSentences(task.blockedReason, ar)[0] ??
      (handling === "gm_waiting_hold"
        ? ar ? arabic`ينتظر هذا العمل شيئاً آخر، والمدير يتابعه. لا يلزمك شيء الآن.` : "This work waits for something else, and the manager keeps an eye on it. You need not do anything now."
        : ar ? arabic`توقف هذا العمل. ما كتبه الفريق عن السبب في التفاصيل التقنية.` : "This work has stopped. What the team wrote about the reason stands in the technical details.")
    );
  };
  const sentence = says();
  /** The answer to "do I have to do something?", for work that rests and goes on without him. */
  const calm = ((): string | null => {
    // A project that rests goes on only when somebody starts it again.
    if (!sentence || said || !isAgents || cards.length > 0 || !project || project.pausedByOwner || project.status === "paused") return null;
    if (!restsWithoutHim(task, snapshot, asks)) return null;
    const nothing = ar ? arabic`لا يلزمك شيء الآن.` : "You need not do anything now.";
    const what = waitsForWhat(task, ar);
    if (task.stage === "blocked") return what ? (ar ? arabic`المدير يتابعه. ${nothing}` : `The manager keeps an eye on it. ${nothing}`) : null;
    if (task.stage !== "backlog") return null;
    // Where he is asked before every task, the next one does not start by itself.
    if (task.startWait?.code !== "held") return waitsForOther && project.autonomyMode !== "supervised" ? (ar ? arabic`يبدأ وحده بعد ذلك. ${nothing}` : `It starts by itself after that. ${nothing}`) : null;
    const back = what && managerIsBack(task, ar, now);
    return back ? (ar ? arabic`ينظر فيه المدير من جديد ${back}. ${nothing}` : `The manager looks at it again ${back.replace(/^(?=\d)/, "at ")}. ${nothing}`) : nothing;
  })();
  const startedAt = snapshot.activity.find((entry) => entry.taskId === taskId && entry.kind === "step_dispatched")?.createdAt;
  const since =
    startedAt !== undefined
      ? ar ? arabic`بدأ ${agoText(startedAt, now, ar)}` : `started ${agoText(startedAt, now, ar)}`
      : task.lastHeartbeatAt
        ? ar ? arabic`آخر حركة ${agoText(task.lastHeartbeatAt, now, ar)}` : `last sign of work ${agoText(task.lastHeartbeatAt, now, ar)}`
        : null;

  const goal = task.targetOutcome.trim();
  const about = aboutWork(task, ar) || (goal === task.title.trim() ? "" : plainGoal(goal, ar));
  const namedByCard = asksAbout(...NAMES_THE_WORK);
  /** Work without a result is explained at once under its name. */
  const aboutAbove = isResult || namedByCard ? "" : aboutWork(task, ar);
  const goalLine = aboutAbove ? "" : about;
  const changed = isResult ? whatChanged(task, evidence, ar) : [];

  /** `withMedia`: a picture or video already shows what it is. Without one his eyes need something else to hold on to. */
  const words = (withMedia: boolean): ReactNode => {
    if (changed.length === 0) {
      const line = goalLine || (isResult && !withMedia
        ? ar ? arabic`لم يكتب الفريق عن النتيجة بكلمات بسيطة. ما كتبه في التفاصيل التقنية.` : "The team wrote nothing about the result in plain words. What it wrote stands in the technical details."
        : "");
      return line ? (
        <p className={withMedia || sentence ? "cc-work-text cc-hero-goal-text" : "cc-work-lead cc-hero-goal-text"} dir={goalLine ? undefined : resolveTextDir(line, locale)}>
          {goalLine ? (
            <>
              {ar ? arabic`الهدف: ` : "The goal: "}
              <OwnDir>{shortened(goalLine)}</OwnDir>
            </>
          ) : (
            line
          )}
        </p>
      ) : null;
    }
    const lead = withMedia ? 0 : firstWords(changed);
    const first = changed.slice(0, lead).join(" ");
    const rest = changed.slice(lead).join(" ");
    // So few words say nothing without what the work was for.
    const isShort = changed.join(" ").length < 40;
    return (
      <>
        {first ? (
          <p className="cc-work-lead cc-hero-goal-text" dir={resolveTextDir(first, locale)}>
            {first}
          </p>
        ) : null}
        {rest ? (
          <section className="cc-ev-block" aria-label={ar ? arabic`ما الذي تغيّر` : "What changed"}>
            <span className="cc-form-label">{ar ? arabic`ما الذي تغيّر` : "What changed"}</span>
            <ThreeLines text={rest} locale={locale} />
          </section>
        ) : null}
        {isShort && goalLine ? (
          <p className="cc-work-text">
            {ar ? arabic`الهدف: ` : "The goal: "}
            <OwnDir>{shortened(goalLine)}</OwnDir>
          </p>
        ) : null}
      </>
    );
  };

  const approvedBy = APPROVED_BY[task.approvalSource];
  const doneSubtasks = subtasks.filter((s) => s.status === "done").length;
  const name = taskName(task);
  /** Before he answers the question whether the work is good, he looks at it. Any other question comes first. */
  const questions = (
    <OwnerMatters
      items={cards}
      snapshot={snapshot}
      locale={locale}
      label={ar ? arabic`ينتظرك في هذا العمل` : "Waits for you in this work"}
      onOpenTask={() => {
        result.current?.scrollIntoView?.({ block: "start" });
        return true;
      }}
    />
  );

  return (
    <div className="cc-inspector-shell cc-work-sheet" dir={ar ? "rtl" : "ltr"}>
      <header className="cc-work-head">
        {project ? <ProjectAvatar projectId={project.projectId} name={project.name} size="xs" /> : null}
        <p className="cc-owner-card-from">{project ? <bdi>{project.name}</bdi> : null}</p>
        <span className={`cc-state cc-state-${state.tone}`}>{state.text}</span>
        {onClose ? (
          <button type="button" className="cc-round-btn" onClick={onClose} aria-label={ar ? arabic`إغلاق` : "Close"}>
            <span aria-hidden="true">×</span>
          </button>
        ) : null}
      </header>
      <div ref={page} className="cc-inspector-scroll">
        {namedByCard ? null : (
          <div className="cc-ev-block">
            <h2 className="cc-owner-card-title" dir={resolveTextDir(name, locale)}>
              {name}
            </h2>
            {aboutAbove ? (
              <p className="cc-work-text" dir={resolveTextDir(aboutAbove, locale)}>
                {aboutAbove}
              </p>
            ) : null}
            {task.stage === "done" && !said ? (
              <p className="cc-work-when">
                {ar ? arabic`أُنجز ` : "Finished "}
                <bdi>{ownerTime(task.finishedAt ?? task.updatedAt, now, locale)}</bdi>
                {approvedBy ? (ar ? arabic`، و${approvedBy.ar}` : `, ${approvedBy.en}`) : null}
              </p>
            ) : null}
          </div>
        )}
        {wish ? (
          <section className="cc-ev-block" aria-label={ar ? arabic`ما طلبته` : "What you asked for"}>
            <span className="cc-form-label">{ar ? arabic`ما طلبته` : "What you asked for"}</span>
            <ThreeLines text={wish} locale={locale} />
          </section>
        ) : null}
        {sentence ? (
          <div className="cc-ev-block">
            <p className="cc-work-lead" dir={resolveTextDir(sentence, locale)}>
              {sentence}
            </p>
            {calm ? <p className="cc-work-when">{calm}</p> : null}
            {task.stage === "doing" && (seat || since) ? (
              <p className="cc-work-when cc-work-who">
                {seat ? (
                  <>
                    <AgentRoleIcon roleKey={resolveSeatRoleKey(seat)} />
                    <bdi>{ownName(seat.name, ar)}</bdi>
                  </>
                ) : null}
                {since ? <span>{since}</span> : null}
              </p>
            ) : null}
          </div>
        ) : null}
        {review ? null : questions}
        <div ref={result} className="cc-owner-card-body">
          <ApprovalEvidenceView
            task={task}
            evidence={evidence}
            subtaskCounts={{ done: doneSubtasks, total: subtasks.length }}
            reviewLane={task.reviewLane}
            isHold={
              detectHoldOrIncompleteEvidence({
                title: task.title,
                criticSummary: task.criticSummary,
                criticVerdict: task.criticVerdict,
                evidenceSummaries: evidence.map((e) => e.summary),
                caveats: evidence.flatMap((e) => e.caveats),
                ar,
              }).isHold
            }
            mode="drawer"
            deciding={review !== null}
            isResult={isResult}
            attempt={attempt}
            onRetry={() => setAttempt((n) => n + 1)}
            words={(withMedia) => (
              <>
                {words(withMedia)}
                {steps.length > 0 ? <Steps steps={steps} locale={locale} /> : null}
                {review ? questions : null}
              </>
            )}
            options={
              <TaskOptions
                task={task}
                seat={seat}
                evidence={evidence}
                board={snapshot}
                waitsFor={matters.map(({ kind }) => kind)}
                answered={said !== undefined}
                startsAbove={start !== null}
                locale={locale}
                onStart={(force) => (startMatter(task) === "none" ? void startTask(rpc, taskId, ar, { force }) : setWanted({ force }))}
                onSay={(open) => setReply((was) => ({ ...was, open }))}
                onOpenChat={onOpenChat}
              />
            }
            locale={locale}
          >
            <TaskTechnical
              task={task}
              project={project}
              seat={seat}
              subtasks={subtasks}
              evidence={evidence}
              pipeline={pipeline}
              board={snapshot}
              locale={locale}
            />
          </ApprovalEvidenceView>
        </div>
      </div>
      <ReviewFoot
        key={taskId}
        task={task}
        item={review}
        start={rests && wanted ? { label: "", ...wanted, onBack: () => setWanted(null) } : start}
        board={snapshot}
        locale={locale}
        onShowNew={() => page.current?.scrollTo?.({ top: 0 })}
      />
    </div>
  );
}

const NO_PROJECT = {} as ProjectProfile;

/** Nothing to show, said in one sentence with the one way on. */
function NothingHere({ says, way, onPress, locale }: { says: string; way: string; onPress: () => void; locale: BoardLocale }) {
  return (
    <div className="cc-inspector-shell cc-work-sheet" dir={locale === "ar" ? "rtl" : "ltr"}>
      <div className="cc-inspector-scroll">
        <p className="cc-work-lead" role="status">
          {says}
        </p>
        <button type="button" className="cc-answer-btn" onClick={onPress}>
          {way}
        </button>
      </div>
    </div>
  );
}

/** The details of the work with this id, as the board has it now. Null: he has not opened any. */
export function TaskSheet({
  taskId,
  onClose,
  onLeave,
  onOpenChat,
}: {
  taskId: string | null;
  onClose?: () => void;
  /** Leads to the page with his projects, from a place beside it. */
  onLeave: () => void;
  onOpenChat?: (projectId: string, seatId: string) => void;
}) {
  const { snapshot, locale } = useBoardUi();
  const ar = locale === "ar";
  const task = snapshot.tasks.find((t) => t.id === taskId);
  if (!task) {
    return (
      <NothingHere
        locale={locale}
        says={
          taskId
            ? ar ? arabic`لم يعد هذا العمل على اللوحة.` : "This work is no longer on the board."
            : ar ? arabic`اختر عملاً من صفحتك لترى تفاصيله هنا.` : "Choose a task on your page to see its details here."
        }
        way={onClose ? (ar ? arabic`إغلاق` : "Close") : ar ? arabic`افتح صفحتي` : "Open my page"}
        onPress={onClose ?? onLeave}
      />
    );
  }
  return <TaskDetails key={task.id} {...partsOf(snapshot, task)} locale={locale} onClose={onClose} onOpenChat={onOpenChat} />;
}

function partsOf(board: BoardSnapshot, task: TaskItem) {
  return {
    task,
    project: board.projects.find((p) => p.projectId === task.projectId) ?? null,
    seat: board.seats.find((s) => s.id === task.assignedSeatId) ?? null,
    subtasks: board.subtasks.filter((s) => s.taskId === task.id).sort((a, b) => a.orderIndex - b.orderIndex),
    evidence: board.evidence.filter((e) => e.taskId === task.id),
    pipeline: board.pipelines.find((p) => p.id === task.pipelineTemplateId) ?? null,
    escalation: board.escalations.find((e) => e.taskId === task.id && e.level !== "resolved") ?? null,
  };
}
