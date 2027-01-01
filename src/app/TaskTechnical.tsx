import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Markdown, experimental_Diff as DiffViewer, useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { cutAtWord } from "../shared/cut-text";
import { SHOWN } from "../shared/field-limits";
import {
  SUBTASK_STATUS_LABELS_AR,
  SUBTASK_STATUS_LABELS_EN,
  computeTaskProgress,
  areProjectChecks,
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
import { boardAction, isHeld, moveStep, savingAction } from "./board-action";
import { SwitchRow } from "./Choice";
import { hasHandedOver } from "./his-wish";
import { InteractiveLinkBoundary } from "./InteractiveThreadChat";
import { EFFORT, useModelName } from "./model-settings";
import { CHAT_NOT_OPENED, NOT_DONE, NOT_HANDED_OFF } from "./owner-errors";
import { startWaitText } from "./StartWait";
import { Ways } from "./TaskOptions";
import { Fold, ThreeLines, useKept } from "./ui";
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

/** What the team wrote for itself, and what only a specialist needs. It stands in the last fold of the details. */
export function TaskTechnical({
  task,
  project,
  seat,
  subtasks,
  evidence,
  pipeline,
  board,
  locale,
}: {
  task: TaskItem;
  project: ProjectProfile | null;
  seat: AgentSeat | null;
  subtasks: readonly SubtaskItem[];
  evidence: readonly EvidenceItem[];
  pipeline: PipelineTemplate | null;
  board: BoardSnapshot;
  locale: BoardLocale;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const act = boardAction(ar);
  const save = savingAction(rpc, ar);
  const now = Date.now();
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
  const isInProject = !unfinished && (task.mergeStatus === "merged" || task.mergeStatus === "no_changes");
  const diary = board.activity.filter((entry) => entry.taskId === task.id).slice(0, DIARY_LINES);
  /** Whole texts of the team, mostly notes among agents. */
  const texts: readonly (readonly [string, string | null | undefined])[] = [
    [ar ? arabic`الهدف كما كتبه الفريق` : "The goal as the team wrote it", task.targetOutcome.trim()],
    [ar ? arabic`لماذا لم يبدأ` : "Why it has not started", startWaitText(task, ar)],
    [
      ar ? arabic`سبب التوقف كما كتبه المدير` : "Why it stands still, as the manager wrote it",
      task.stage === "blocked" && !isHeldByOwner(task) && task.blockedReason.trim() ? humanizeTechnicalText(task.blockedReason, ar).plain : null,
    ],
    [ar ? arabic`نتيجة الفحص` : "What the check found", task.criticSummary && humanizeTechnicalText(task.criticSummary, ar).plain],
    [ar ? arabic`آخر مشكلة` : "The last problem", unfinished && task.lastError ? humanizeTechnicalText(task.lastError, ar).plain : null],
    [ar ? arabic`آخر ما سُلّم` : "Last handed over", latestHandoff && `${latestHandoff.stepName}: ${cutAtWord(latestHandoff.summary, SHOWN.summary)}`],
  ];
  const facts: readonly (readonly [string, string | null | undefined])[] = [
    [ar ? arabic`الوكيل` : "Agent", seat && ownName(seat.name, ar)],
    [ar ? arabic`النموذج` : "Model", seat?.model && nameOf({ providerId: seat.providerId ?? "", model: seat.model })],
    [ar ? arabic`الجهد` : "Effort", seat?.reasoningLevel && (EFFORT[seat.reasoningLevel]?.[locale] ?? seat.reasoningLevel)],
    [ar ? arabic`المجلد` : "Folder", project?.sourcePath],
    [ar ? arabic`فرع Git` : "Git branch", task.branchName],
    [ar ? arabic`الملفات المحجوزة له` : "Files kept for it", task.ownedPaths?.join(ar ? arabic`، ` : ", ")],
    [ar ? arabic`مكانه من المشروع` : "Where it stands", task.mergeStatus && task.mergeStatus !== "none" ? mergeStatusLabel(task.mergeStatus, ar) : null],
  ];
  const hasChecks = (project?.verifyCommands ?? []).length > 0;
  const receipt = task.lastExecutionReceipt ?? NOT_CHECKED;
  const saveWork = (change: { useSwarm?: boolean; swarmMaxAgents?: number }) =>
    save(() => rpc.call("updateTask", { id: task.id, ...change }), NOT_DONE);

  return (
    <>
      <p className="cc-item-notes">
        {ar ? arabic`كتب الفريق هذا الجزء لنفسه، ولا تحتاج إليه لتتابع العمل.` : "The team wrote this part for itself. You do not need it to follow the work."}
      </p>
      {texts.map(([label, text]) =>
        text ? (
          <section key={label} className="cc-ev-block" aria-label={label}>
            <span className="cc-form-label">{label}</span>
            <ThreeLines text={text} locale={locale} />
          </section>
        ) : null,
      )}
      <section className="cc-ev-block" aria-label={ar ? arabic`من يعمل عليه وأين` : "Who works on it and where"}>
        <span className="cc-form-label">{ar ? arabic`من يعمل عليه وأين` : "Who works on it and where"}</span>
        <p className="cc-item-notes">
          {ar ? arabic`التقدم` : "Progress"} <span className="cc-ltr-num">{prog.activePct}%</span>
          {currentStep ? (
            <>
              {ar ? arabic`، الخطوة ` : ", step "}
              <span className="cc-ltr-num">
                {task.currentStepIndex + 1}/{pipeline?.steps.length ?? 1}
              </span>{" "}
              {currentStep.gate !== "owner" || (task.stage === "review" && !isGmReview)
                ? stepName(currentStep, ar)
                : isGmReview
                  ? ar ? arabic`مراجعة المدير` : "The manager reviews it"
                  : ar ? arabic`الاعتماد` : "The approval"}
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
        <p className="cc-item-notes" role="status">
          {describeCheckResult(receipt, areProjectChecks(receipt, project?.verifyCommands ?? []), ar)}
        </p>
      </section>
      <Ways
        ways={[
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
              void save(
                () =>
                  rpc.call("toggleTaskThreadVisibility", {
                    taskId: task.id,
                    visibility: task.threadVisibility === "hidden" ? "visible" : "hidden",
                  }),
                NOT_DONE,
              ),
          },
          hasHandedOver(task, evidence) && !isInProject && Boolean(task.branchName || task.environmentId) && {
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
          hasChecks && {
            label: checking ? (ar ? arabic`تعمل الفحوص…` : "The checks are running…") : ar ? arabic`شغّل فحوص المشروع الآن` : "Run the project's checks now",
            busy: checking,
            onClick: () => {
              setChecking(() => true);
              void act(() => rpc.call("runTaskVerificationNow", { taskId: task.id })).then(() => setChecking(() => false));
            },
          },
        ]}
      />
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
                    onClick={() => void save(() => rpc.call("handoffSubtaskToAgent", { subtaskId: sub.id }), NOT_HANDED_OFF)}
                  >
                    {ar ? arabic`سلّم للفريق` : "Give to the team"}
                  </button>
                ) : null}
              </Fragment>
            ))}
          </div>
        </section>
      ) : null}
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
