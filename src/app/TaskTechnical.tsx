import { Fragment, useEffect, useId, useState, type ReactNode } from "react";
import { Markdown, experimental_Diff as DiffViewer, useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { cutAtWord } from "../shared/cut-text";
import { FIELD_LIMITS, SHOWN } from "../shared/field-limits";
import type { OwnerQueueItem } from "../shared/owner-queue";
import {
  SUBTASK_STATUS_LABELS_AR,
  SUBTASK_STATUS_LABELS_EN,
  computeTaskProgress,
  describeCheckResult,
  humanizeTechnicalText,
  mergeStatusLabel,
  ownerTime,
  ownName,
  resolveTextDir,
  type AgentSeat,
  type BoardLocale,
  type BoardSnapshot,
  type EvidenceItem,
  type PipelineTemplate,
  type ProjectProfile,
  type SubtaskItem,
  type TaskItem,
} from "../shared/ui-model";
import { isHeldByOwner } from "../shared/governance-policy";
import { boardAction, holdAct, isHeld, moveStep } from "./board-action";
import { SwitchRow } from "./Choice";
import { isHisRequest } from "./his-wish";
import { InteractiveLinkBoundary } from "./InteractiveThreadChat";
import { useModelName } from "./model-settings";
import { CHAT_NOT_OPENED, NOT_DONE, NOT_HANDED_OFF, NOT_SAVED, UNDO_FAILED, type OwnerText } from "./owner-errors";
import { NamedField } from "./ProjectWindow";
import { startWaitText } from "./StartWait";
import { applySnapshot } from "./store";
import { Fold, isolated, useKept } from "./ui";
import { stepName } from "./work-steps";
import { arabic } from "../shared/arabic";

type DiffFileEntry = {
  path: string;
  additions: number;
  deletions: number;
  changeKind: string;
  patch: string | null;
  truncated: boolean;
};

/** The files the work has changed. They are read only when he opens this part. */
function TaskChanges({ taskId, locale }: { taskId: string; locale: BoardLocale }) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const [diffView, setDiffView] = useState<"unified" | "split">("unified");
  const [diffFiles, setDiffFiles] = useState<DiffFileEntry[]>([]);
  const [diffStatus, setDiffStatus] = useState<string>("loading");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  /** Changes of single files by path. Null: there is no text to show for that file. */
  const [patches, setPatches] = useState<Record<string, string | null>>({});

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("getTaskDiffFiles", { taskId })
      .then((res) => {
        if (cancelled) return;
        setDiffStatus(res.outcome);
        setDiffFiles(res.files);
        if (res.files[0]) void showFile(res.files[0]);
      })
      .catch(() => {
        if (!cancelled) setDiffStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, rpc]);

  const showFile = async (file: DiffFileEntry) => {
    setSelectedPath(file.path);
    let { patch } = file;
    if (patch === null) {
      try {
        ({ patch } = await rpc.call("getTaskDiffFile", { taskId, path: file.path }));
      } catch {
        toast.error(ar ? arabic`تعذّر تحميل تغييرات هذا الملف` : "Could not load the changes of this file");
        return;
      }
    }
    setPatches((known) => ({ ...known, [file.path]: patch || null }));
  };

  const selectedPatch = selectedPath ? patches[selectedPath] : undefined;

  return (
    <>
      <div className="cc-other-ways">
        <button
          type="button"
          className="cc-other-btn"
          aria-pressed={diffView === "unified"}
          onClick={() => setDiffView("unified")}
        >
          {ar ? arabic`في عمود واحد` : "In one column"}
        </button>
        <button
          type="button"
          className="cc-other-btn"
          aria-pressed={diffView === "split"}
          onClick={() => setDiffView("split")}
        >
          {ar ? arabic`جنباً إلى جنب` : "Side by side"}
        </button>
      </div>
      {diffStatus === "loading" ? (
        <p className="cc-item-notes" role="status">
          {ar ? arabic`تصل التغييرات الآن…` : "The changes are coming…"}
        </p>
      ) : diffFiles.length === 0 ? (
        <p className="cc-item-notes">
          {diffStatus === "no_environment"
            ? ar
              ? arabic`لم يبدأ هذا العمل بعد، فلا تغييرات له.`
              : "This work has not started yet, so it has no changes."
            : diffStatus === "not_applicable"
              ? ar
                ? arabic`مجلد هذا العمل لا يستخدم Git، لذلك لا يمكن عرض تغييراته.`
                : "The folder of this work does not use Git, so its changes cannot be shown."
              : diffStatus === "error"
                ? ar
                  ? arabic`تعذّرت قراءة التغييرات الآن. افتح هذا الجزء مرة أخرى بعد قليل.`
                  : "The changes could not be read right now. Open this part again in a moment."
                : ar
                  ? arabic`لم يغيّر هذا العمل أي ملف.`
                  : "This work has not changed any files."}
        </p>
      ) : (
        <>
          <div className="cc-other-ways">
            {diffFiles.map((file) => (
              <button
                key={file.path}
                type="button"
                className="cc-other-btn"
                aria-pressed={selectedPath === file.path}
                onClick={() => void showFile(file)}
              >
                <bdi dir="ltr">
                  {file.path} (+{file.additions} -{file.deletions})
                </bdi>
              </button>
            ))}
          </div>
          {selectedPath && selectedPatch ? (
            <DiffViewer
              patch={selectedPatch}
              path={selectedPath}
              view={diffView}
              showLineNumbers
            />
          ) : selectedPatch === null ? (
            <p className="cc-item-notes">
              {ar
                ? arabic`لا يمكن عرض تغييرات هذا الملف كنص، فقد يكون صورة أو ملفًا كبيرًا جدًا.`
                : "The changes of this file cannot be shown as text. It may be an image or a very large file."}
            </p>
          ) : null}
        </>
      )}
    </>
  );
}

/** The agents that the agent of this work has called in. Counting them takes a moment, so only when he asks. */
function Helpers({ taskId, projectId, locale }: { taskId: string; projectId: string; locale: BoardLocale }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const [helpers, setHelpers] = useState<readonly { threadId: string; title: string }[] | "loading" | "failed">("loading");
  useEffect(() => {
    let cancelled = false;
    rpc
      .call("getLiveDeskSnapshot", { projectId })
      .then(({ activeSwarms }) => activeSwarms.find((swarm) => swarm.taskId === taskId)?.descendants ?? [])
      .catch(() => "failed" as const)
      .then((found) => void (cancelled || setHelpers(found)));
    return () => {
      cancelled = true;
    };
  }, [taskId, projectId, rpc]);
  if (typeof helpers === "string" || helpers.length === 0) {
    return (
      <p className="cc-item-notes" role="status">
        {helpers === "loading"
          ? ar ? arabic`يُسأل Cloudroom عنهم...` : "Asking Cloudroom..."
          : helpers === "failed"
            ? ar ? arabic`تعذّر السؤال عنهم الآن. افتح هذا الجزء مرة أخرى بعد قليل.` : "They could not be asked for right now. Open this part again in a moment."
            : ar ? arabic`يعمل عليه وكيل واحد دون مساعدين.` : "One agent works on it without helpers."}
      </p>
    );
  }
  return (
    <div className="cc-other-ways">
      {helpers.map(({ threadId, title }) => (
        <button key={threadId} type="button" className="cc-other-btn" onClick={() => navigate.toThread(threadId, { split: true })}>
          {title}
        </button>
      ))}
    </div>
  );
}

/** Our words, and behind them what the team wrote, which may be in another language. */
function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="cc-item-notes">
      {label}: <bdi>{children}</bdi>
    </p>
  );
}

const NOT_CHECKED = { commands: [], harnessPassed: null };

/** The diary of one piece of work stays readable: the last news of it. */
const DIARY_LINES = 20;

/** What only a specialist needs about a piece of work. It stands in the one fold at the end of its details. */
export function TaskTechnical({
  task,
  project,
  seat,
  subtasks,
  evidence,
  pipeline,
  board,
  waitsFor,
  answered,
  startsAbove,
  locale,
  onStart,
  onSay,
  onOpenChat,
}: {
  task: TaskItem;
  project: ProjectProfile | null;
  seat: AgentSeat | null;
  subtasks: readonly SubtaskItem[];
  evidence: readonly EvidenceItem[];
  pipeline: PipelineTemplate | null;
  board: BoardSnapshot;
  /** What he has a card or a question about in this work. */
  waitsFor: readonly OwnerQueueItem["kind"][];
  /** His answer to this work is on its way. */
  answered: boolean;
  /** The button that starts it stands under the details already. */
  startsAbove: boolean;
  locale: BoardLocale;
  onStart: (force: boolean) => void;
  onSay: (open: "words" | "changes") => void;
  onOpenChat?: (projectId: string, seatId: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const act = boardAction(ar);
  const now = Date.now();
  const [own, setOwn] = useKept(`evidence for ${task.id}`, "");
  const ownField = useId();
  const nameOf = useModelName();
  // Both can take minutes, and he may close this part meanwhile.
  const [checking, setChecking] = useKept(`checks for ${task.id}`, false);
  const [adding, setAdding] = useKept(`into the project ${task.id}`, false);

  const prog = computeTaskProgress(task, subtasks);
  const currentStep = pipeline?.steps[task.currentStepIndex] ?? null;
  const subStatusLabels = ar ? SUBTASK_STATUS_LABELS_AR : SUBTASK_STATUS_LABELS_EN;
  const isGmReview = task.stage === "review" && task.reviewLane !== "owner";
  const latestHandoff = task.handoffPackets?.at(-1) ?? null;
  const isAgents = task.ownerKind === "agent";
  const unfinished = task.stage !== "done";
  /** The team has handed something over. Before that nothing can be approved or go into the project. */
  const hasResult = !unfinished || task.stage === "review" || evidence.some((e) => !isHisRequest(e));
  const isInProject = !unfinished && (task.mergeStatus === "merged" || task.mergeStatus === "no_changes");
  const diary = board.activity.filter((entry) => entry.taskId === task.id).slice(0, DIARY_LINES);
  const facts: readonly (readonly [string, string | null | undefined])[] = [
    [ar ? arabic`الهدف كما كتبه الفريق` : "The goal as the team wrote it", task.targetOutcome.trim()],
    [ar ? arabic`لماذا لم يبدأ` : "Why it has not started", startWaitText(task, ar)],
    [ar ? arabic`نتيجة الفحص` : "What the check found", task.criticSummary && humanizeTechnicalText(task.criticSummary, ar).plain],
    [
      ar ? arabic`سبب التوقف كما كتبه المدير` : "Why it stands still, as the manager wrote it",
      task.stage === "blocked" && !isHeldByOwner(task) && task.blockedReason.trim() ? humanizeTechnicalText(task.blockedReason, ar).plain : null,
    ],
    [ar ? arabic`آخر مشكلة` : "The last problem", unfinished && task.lastError ? humanizeTechnicalText(task.lastError, ar).plain : null],
    [ar ? arabic`الوكيل` : "Agent", seat && ownName(seat.name, ar)],
    [ar ? arabic`النموذج` : "Model", seat?.model && nameOf({ providerId: seat.providerId ?? "", model: seat.model })],
    [ar ? arabic`الجهد` : "Effort", seat?.reasoningLevel],
    [ar ? arabic`المجلد` : "Folder", project?.sourcePath],
    [ar ? arabic`فرع Git` : "Git branch", task.branchName],
    [ar ? arabic`الملفات المحجوزة له` : "Files kept for it", task.ownedPaths?.join(ar ? arabic`، ` : ", ")],
  ];

  const runAction = async <T extends { snapshot: BoardSnapshot }>(fn: () => Promise<T>, failed: OwnerText): Promise<T | null> => {
    const res = await act(fn, { failed });
    if (res) return res;
    // After a lost answer the change may be saved all the same: the server's board tells.
    void rpc
      .call("getBoardSnapshot", null)
      .then(({ snapshot }) => applySnapshot(snapshot))
      .catch(() => undefined);
    return null;
  };
  const saveWork = (change: { useSwarm?: boolean; swarmMaxAgents?: number }) =>
    runAction(() => rpc.call("updateTask", { id: task.id, ...change }), NOT_DONE);

  const asks = (...kinds: OwnerQueueItem["kind"][]) => waitsFor.some((kind) => kinds.includes(kind));
  const ways: readonly (false | null | undefined | { label: string; disabled?: boolean; busy?: boolean; onClick: () => void })[] = [
    isAgents && unfinished && hasResult && !answered && !asks("own_step") && {
      label: asks("review") ? (ar ? arabic`اعتمد مع ملاحظة` : "Approve with a note") : ar ? arabic`اعتمده كما هو الآن` : "Approve it as it is now",
      onClick: () => onSay("words"),
    },
    isAgents && unfinished && !asks("review") && !answered && {
      label: ar ? arabic`اطلب تعديلاً` : "Ask for changes",
      onClick: () => onSay("changes"),
    },
    isAgents && !startsAbove && task.stage === "blocked" && !asks("escalation", "blocked", "takeover") && {
      label: ar ? arabic`جرّب مرة أخرى` : "Try again",
      onClick: () => onStart(true),
    },
    isAgents && !startsAbove && task.stage === "backlog" && !asks("put_off") && {
      label: ar ? arabic`ابدأه متى أمكن` : "Start it as soon as it can",
      onClick: () => onStart(false),
    },
    !isAgents && unfinished && !asks("own_step") && {
      label: ar ? arabic`سلّمه للفريق` : "Give it to the team",
      disabled: isHeld(board, "hand_over", task.id),
      onClick: () => void holdAct(rpc, { kind: "hand_over", id: task.id }, ar, NOT_HANDED_OFF),
    },
    !unfinished && task.approvalSource === "auto_critic" && {
      label: ar ? arabic`تراجع عن الاعتماد الآلي` : "Take back the automatic approval",
      onClick: () =>
        void runAction(() => rpc.call("reopenAutoApprovedTask", { taskId: task.id }), UNDO_FAILED),
    },
    task.activeThreadId !== null && {
      label: ar ? arabic`افتح محادثة هذا العمل` : "Open the chat of this work",
      onClick: () => navigate.toThread(task.activeThreadId!, { split: true }),
    },
    seat && onOpenChat && {
      label: ar ? arabic`تحدّث مع ${isolated(ownName(seat.name, ar))}` : `Talk to ${isolated(seat.name)}`,
      onClick: () => onOpenChat(task.projectId, seat.id),
    },
    task.activeThreadId !== null && {
      label: ar ? arabic`أرِني متصفّح هذا العمل` : "Show me the browser of this work",
      onClick: () =>
        void act(() => rpc.call("revealOrReleaseTaskBrowser", { taskId: task.id }), { failed: CHAT_NOT_OPENED }).then((res) => {
          if (res?.threadId) navigate.toThread(res.threadId, { split: true });
        }),
    },
    task.activeThreadId !== null && {
      label:
        task.threadVisibility === "hidden"
          ? ar ? arabic`أظهر محادثته في القائمة` : "Show its chat in the sidebar"
          : ar ? arabic`أخفِ محادثته من القائمة` : "Hide its chat from the sidebar",
      onClick: () =>
        void runAction(
          () =>
            rpc.call("toggleTaskThreadVisibility", {
              taskId: task.id,
              visibility: task.threadVisibility === "hidden" ? "visible" : "hidden",
            }),
          NOT_DONE,
        ),
    },
    hasResult && !isInProject && Boolean(task.branchName || task.environmentId) && {
      label: adding ? (ar ? arabic`يُضاف إلى المشروع…` : "Going into the project…") : ar ? arabic`أضفه إلى المشروع الآن` : "Add it to the project now",
      busy: adding,
      onClick: () => {
        setAdding(() => true);
        void act(() => rpc.call("triggerTaskMergeNow", { taskId: task.id })).then((res) => {
          setAdding(() => false);
          if (res?.status === "skipped") {
            toast.warning(ar ? arabic`ليس لهذا العمل نسخة منفصلة لتُضاف.` : "This work has no copy of its own to add.");
          }
        });
      },
    },
    {
      label: checking ? (ar ? arabic`تعمل الفحوص…` : "The checks are running…") : ar ? arabic`شغّل فحوص المشروع الآن` : "Run the project's checks now",
      busy: checking,
      onClick: () => {
        setChecking(() => true);
        void act(() => rpc.call("runTaskVerificationNow", { taskId: task.id })).then(() => setChecking(() => false));
      },
    },
  ];

  return (
    <>
      <p className="cc-item-notes">
        {ar ? arabic`التقدم` : "Progress"} <span className="cc-ltr-num">{prog.activePct}%</span>
        {currentStep ? (
          <>
            {ar ? arabic`، الخطوة ` : ", step "}
            <span className="cc-ltr-num">
              {task.currentStepIndex + 1}/{pipeline?.steps.length ?? 1}
            </span>{" "}
            {isGmReview && currentStep.gate === "owner" ? (ar ? arabic`مراجعة المدير` : "The manager reviews it") : stepName(currentStep, ar)}
          </>
        ) : null}
      </p>
      {facts.map(([label, value]) =>
        value ? (
          <Line key={label} label={label}>
            {value}
          </Line>
        ) : null,
      )}
      {latestHandoff ? (
        <p className="cc-item-notes">
          {ar ? arabic`آخر ما سُلّم` : "Last handed over"} (<bdi>{latestHandoff.stepName}</bdi>): <bdi>{cutAtWord(latestHandoff.summary, SHOWN.summary)}</bdi>
        </p>
      ) : null}
      <p className="cc-item-notes" role="status">
        {describeCheckResult(task.lastExecutionReceipt ?? NOT_CHECKED, (project?.verifyCommands ?? []).length > 0, ar)}
      </p>
      {task.mergeStatus && task.mergeStatus !== "none" ? (
        <Line label={ar ? arabic`مكانه من المشروع` : "Where it stands"}>{mergeStatusLabel(task.mergeStatus, ar)}</Line>
      ) : null}
      <div className="cc-other-ways">
        {ways.map((way, i) =>
          way ? (
            <button
              key={i}
              type="button"
              className="cc-other-btn"
              disabled={way.disabled}
              aria-busy={way.busy}
              onClick={() => way.busy || way.onClick()}
            >
              {way.label}
            </button>
          ) : null,
        )}
      </div>
      {isAgents && unfinished ? (
        <div className="cc-answers">
          <SwitchRow
            title={ar ? arabic`يمكنه أن يستعين بوكلاء آخرين` : "It may call in other agents"}
            note={ar ? arabic`يقسم وكيله العمل عليهم، ويعملون معاً.` : "Its agent shares the work out to them, and they work at the same time."}
            on={task.useSwarm}
            save={(useSwarm) => saveWork({ useSwarm })}
          />
          {task.useSwarm ? (
            <label className="cc-setting-row">
              <span className="cc-answer-text">
                <span className="cc-answer-title">{ar ? arabic`كم وكيلاً على الأكثر` : "How many agents at most"}</span>
              </span>
              <select
                className="cc-field cc-number-field"
                value={task.swarmMaxAgents}
                onChange={(e) => void saveWork({ swarmMaxAgents: Number(e.target.value) })}
              >
                {[2, 3, 4, 5, 6].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      {subtasks.length > 0 ? (
        <section className="cc-ev-block" aria-label={ar ? arabic`خطوات هذا العمل` : "The steps of this work"}>
          <span className="cc-form-label">{ar ? arabic`خطوات هذا العمل` : "The steps of this work"}</span>
          <p className="cc-item-notes">
            {ar ? arabic`كل ضغطة تنقل الخطوة إلى حالتها التالية.` : "Each press moves a step on to its next state."}
          </p>
          <div className="cc-answers">
            {subtasks.map((sub) => (
              <Fragment key={sub.id}>
                <button
                  type="button"
                  className="cc-other-btn"
                  disabled={isHeld(board, "step_done", sub.id)}
                  onClick={() => void moveStep(rpc, sub, ar)}
                >
                  <span className="cc-answer-text">
                    <span className="cc-answer-title" dir={resolveTextDir(sub.title, locale)}>
                      {sub.title}
                    </span>
                    <span className="cc-answer-note">
                      {sub.ownerKind === "human" ? (ar ? arabic`خطوتك، ` : "Yours, ") : ""}
                      {subStatusLabels[sub.status]}
                    </span>
                  </span>
                </button>
                {sub.ownerKind === "human" && sub.status !== "done" ? (
                  <button
                    type="button"
                    className="cc-other-btn"
                    aria-label={ar ? arabic`سلّم للفريق: ${sub.title}` : `Give to the team: ${sub.title}`}
                    onClick={() => void runAction(() => rpc.call("handoffSubtaskToAgent", { subtaskId: sub.id }), NOT_HANDED_OFF)}
                  >
                    {ar ? arabic`سلّم للفريق` : "Give to the team"}
                  </button>
                ) : null}
              </Fragment>
            ))}
          </div>
        </section>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const summary = own.trim();
          if (!summary) return;
          void runAction(() => rpc.call("submitEvidence", { taskId: task.id, summary }), NOT_SAVED).then((saved) => {
            if (saved) setOwn(() => "");
          });
        }}
      >
        <NamedField
          id={ownField}
          label={ar ? arabic`أضف ما رأيته بنفسك` : "Add what you found yourself"}
          placeholder={ar ? arabic`مثلاً: جرّبته ويعمل` : "Like: it works"}
          max={FIELD_LIMITS.evidenceSummary}
          value={own}
          locale={locale}
          onChange={(text) => setOwn(() => text)}
          beside={
            <button type="submit" className="cc-other-btn">
              {ar ? arabic`أضف` : "Add"}
            </button>
          }
        />
      </form>
      {evidence.length > 0 ? (
        <Fold label={ar ? arabic`كل ما كُتب عن هذا العمل (${evidence.length})` : `Everything written about this work (${evidence.length})`}>
          {evidence.map((ev) => (
            <div key={ev.id} className="cc-evidence-item">
              <p className="cc-item-notes" dir={resolveTextDir(ev.summary, locale)}>
                {cutAtWord(ev.summary, SHOWN.summary)}
              </p>
              {ev.details ? (
                <InteractiveLinkBoundary
                  projectId={task.projectId}
                  threadId={task.activeThreadId}
                  locale={locale}
                >
                  <Markdown content={ev.details} />
                </InteractiveLinkBoundary>
              ) : null}
            </div>
          ))}
        </Fold>
      ) : null}
      <Fold label={ar ? arabic`الملفات التي تغيّرت` : "Changed files"}>
        <TaskChanges taskId={task.id} locale={locale} />
      </Fold>
      {task.stage === "doing" && task.activeThreadId ? (
        <Fold label={ar ? arabic`من يساعد في هذا العمل الآن` : "Who helps with this work now"}>
          <Helpers taskId={task.id} projectId={task.projectId} locale={locale} />
        </Fold>
      ) : null}
      {diary.length > 0 ? (
        <Fold label={ar ? arabic`سجلّ هذا العمل` : "The diary of this work"}>
          <ul className="cc-ev-list">
            {diary.map(({ id, createdAt, summary }) => (
              <li key={id} dir={resolveTextDir(summary, locale)}>
                <bdi>{ownerTime(createdAt, now, locale)}</bdi>: {summary}
              </li>
            ))}
          </ul>
        </Fold>
      ) : null}
    </>
  );
}
