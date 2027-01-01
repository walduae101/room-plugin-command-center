import { useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { computeOrchestrationScorecard, isMergeStuck, mergeStatusLabel, resolveTextDir, safetyPointTime, taskName, type BoardLocale } from "../shared/ui-model";
import { useModelLists, useModelName } from "./model-settings";
import { QualityDays } from "./QualityDays";
import type { OwnerText } from "./owner-errors";
import { Setting, useSavedSetting } from "./saved-setting";
import { applySnapshot, useBoardUi } from "./store";
import { countOf, isolated } from "./ui";
import { arabic } from "../shared/arabic";

/** So many models are enough to see who does the work. */
const MOST_MODELS = 6;

/** What the numbers count. */
export const UNIT: OwnerText = {
  ar: arabic`الوحدة جزء من كلمة يقرؤه النموذج أو يكتبه.`,
  en: "A unit is a piece of a word that a model reads or writes.",
};

const SAYS = {
  // Cloudroom gives up on a slow request while the work goes on, so this must not sound like a failure.
  noAnswer: { ar: arabic`لم يصل رد. إن وصلت القائمة فستجدها في محادثة المدير.`, en: "No answer came. If the list arrived, it is in the chat of the manager." },
  sent: { ar: arabic`وصلت القائمة إلى المدير.`, en: "The manager has the list." },
  nothing: { ar: arabic`لم يبقَ ما يُرسل.`, en: "There is nothing left to send." },
} satisfies Record<string, OwnerText>;

/** So many units, in words that are read faster than a long number. */
export function amount(n: number, ar: boolean): string {
  const units = [
    [1e9, arabic`مليار`, "billion"],
    [1e6, arabic`مليون`, "million"],
    [1e3, arabic`ألف`, "thousand"],
  ] as const;
  for (const [size, said, en] of units) if (n >= size) return `${Number((n / size).toFixed(1))} ${ar ? said : en}`;
  return String(Math.max(0, Math.round(n)));
}

const addedText = (n: number, ar: boolean): string =>
  ar
    ? arabic`${countOf(n, ar, { one: arabic`عمل واحد أُضيف`, two: arabic`عملان أُضيفا`, few: arabic`أعمال أُضيفت`, many: arabic`عملاً أُضيف`, hundred: arabic`عمل أُضيف`, en: ["", ""] })} إلى المشاريع.`
    : `${n} ${n === 1 ? "task was" : "tasks were"} added to the projects.`;

/** What the team used up, how often its work was right at once, and work that has not arrived in its project. */
export function UsageAndQuality({ locale }: { locale: BoardLocale }) {
  const ar = locale === "ar";
  const { snapshot } = useBoardUi();
  useModelLists(false);
  const nameOf = useModelName();
  const cost = snapshot.costSummary;
  const score = snapshot.orchestrationScorecard ?? computeOrchestrationScorecard(snapshot);
  /** The books say `provider/model (effort)`. The managers of the projects stand there without a model. */
  const name = (key: string) => {
    const [, providerId, model] = /^([^/:]+)(?:::|\/)(.+?)(?: \([^()]*\))?$/.exec(key) ?? [];
    return model ? nameOf({ providerId: providerId!, model }) : null;
  };
  const models = new Map<string | null, number>();
  for (const m of cost?.byModel ?? []) models.set(name(m.modelKey), (models.get(name(m.modelKey)) ?? 0) + m.totalTokens);
  const unnamed = models.get(null) ?? 0;
  const most = [...models].filter(([model]) => model !== null).sort(([, a], [, b]) => b - a).slice(0, MOST_MODELS);
  // The lines add up to the sum above them.
  const rest = most.reduce((left, [, tokens]) => left - tokens, (cost?.totalTokens ?? 0) - unnamed);

  return (
    <>
      <p className="cc-settings-now">
        {cost && cost.totalTokens > 0
          ? ar
            ? arabic`استهلك فريقك اليوم ${amount(cost.todayTokens, ar)} وحدة، و${amount(cost.totalTokens, ar)} منذ البداية.`
            : `Your team used ${amount(cost.todayTokens, ar)} units today and ${amount(cost.totalTokens, ar)} since the beginning.`
          : ar
            ? arabic`لم يُحسب استهلاك بعد.`
            : "Nothing has been counted yet."}
        {cost && cost.estimatedCredits > 0 ? ` ${ar ? arabic`يعادل ذلك ${Math.round(cost.estimatedCredits)} من رصيد Cloudroom.` : `That is worth about ${Math.round(cost.estimatedCredits)} Cloudroom credits.`}` : null}
      </p>
      <p className="cc-owner-card-note">{UNIT[locale]}</p>
      {score.doneTasks > 0 ? (
        <p className="cc-owner-card-note">
          {ar
            ? arabic`نجح من أول محاولة: ${score.firstPassRatePct}% من الأعمال.`
            : `Right at the first attempt: ${score.firstPassRatePct}% of the tasks.`}
          {score.mergedCount > 0 ? ` ${addedText(score.mergedCount, ar)}` : null}
          {score.doomLoopsCaught > 0 ? (ar ? arabic` أوقفنا ${countOf(score.doomLoopsCaught, ar, { one: arabic`مرة واحدة`, two: arabic`مرتين`, few: arabic`مرات`, many: arabic`مرة`, en: ["", ""] })} وكيلاً كان يكرر نفسه.` : ` Agents that repeated themselves were stopped ${score.doomLoopsCaught} ${score.doomLoopsCaught === 1 ? "time" : "times"}.`) : null}
        </p>
      ) : null}
      <QualityDays locale={locale} />
      {models.size > 0 ? (
        <ul className="cc-names">
          {most.map(([model, tokens]) => (
            <li key={model}>
              <bdi>{model}</bdi>: {amount(tokens, ar)}
            </li>
          ))}
          {rest > 0 ? <li>{ar ? arabic`نماذج أخرى: ${amount(rest, ar)}` : `Other models: ${amount(rest, ar)}`}</li> : null}
          {unnamed > 0 ? <li>{ar ? arabic`المديرون وما لا نعرف نموذجه: ${amount(unnamed, ar)}` : `The managers, and work whose model is not known: ${amount(unnamed, ar)}`}</li> : null}
        </ul>
      ) : null}
      <StuckWork locale={locale} />
      <LeftOverWork locale={locale} />
      {snapshot.boardCopyAt ? (
        <p className="cc-owner-card-note">
          {ar ? arabic`تُحفظ نسخة من بيانات اللوحة كل يوم. الأحدث: ${safetyPointTime(snapshot.boardCopyAt, ar)}.` : `The board's data is copied every day. Newest copy: ${safetyPointTime(snapshot.boardCopyAt, ar)}.`}
        </p>
      ) : null}
    </>
  );
}

/** Finished work that will not reach its project by itself. */
function StuckWork({ locale }: { locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const { snapshot } = useBoardUi();
  const [busy, setBusy] = useState<string | null>(null);
  // Work that went back to its agent gets a new merge.
  const stuck = (snapshot.mergeQueue ?? []).flatMap((merge) => {
    const task = snapshot.tasks.find((t) => t.id === merge.taskId);
    return isMergeStuck(merge.status) && task?.stage === "done" && task.mergeStatus === merge.status ? [{ merge, task }] : [];
  });
  if (stuck.length === 0) return null;
  const act = async (id: string, what: "retryMergeQueueItem" | "dismissMergeQueueItem") => {
    setBusy(id);
    // Nothing brings this back, so there is no way back to offer either.
    await save("stuck work", async () => (applySnapshot((await rpc.call(what, { id })).snapshot), {}), null);
    setBusy(null);
  };
  return (
    <Setting at="stuck work">
      <h3>{ar ? arabic`أُنجز ولم يدخل المشروع بعد` : "Finished, but not in the project yet"}</h3>
      <ul className="cc-home-list">
        {stuck.map(({ merge, task }) => (
          <li key={merge.id} className="cc-service">
            <span className="cc-answer-text">
              <span className="cc-answer-title" dir={resolveTextDir(taskName(task), locale)}>
                {taskName(task)}
              </span>
              <span className="cc-answer-note">{mergeStatusLabel(merge.status, ar)}</span>
            </span>
            <button type="button" className="cc-quiet-btn" disabled={busy !== null} aria-label={ar ? arabic`حاول من جديد: ${taskName(task)}` : `Try again: ${taskName(task)}`} onClick={() => void act(merge.id, "retryMergeQueueItem")}>
              {ar ? arabic`حاول من جديد` : "Try again"}
            </button>
            <button type="button" className="cc-quiet-btn" disabled={busy !== null} aria-label={ar ? arabic`أبعده من هنا: ${taskName(task)}` : `Take it off this list: ${taskName(task)}`} onClick={() => void act(merge.id, "dismissMergeQueueItem")}>
              {ar ? arabic`أبعده من هنا` : "Take off"}
            </button>
          </li>
        ))}
      </ul>
    </Setting>
  );
}

/** Work of earlier times that never arrived in a project. Its manager decides; the owner can remind him. */
function LeftOverWork({ locale }: { locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot } = useBoardUi();
  const [sending, setSending] = useState<string | null>(null);
  const [said, setSaid] = useState<{ projectId: string; text: OwnerText } | null>(null);
  const projects = snapshot.projects.filter((p) => !p.hidden && (p.leftOverBranches ?? 0) > 0);
  if (projects.length === 0) return null;
  const send = async (projectId: string) => {
    setSending(projectId);
    setSaid(null);
    const answer = await rpc.call("sendLeftOverWork", { projectId }).catch(() => null);
    if (answer) applySnapshot(answer.snapshot);
    setSaid({ projectId, text: !answer ? SAYS.noAnswer : answer.sent > 0 ? SAYS.sent : SAYS.nothing });
    setSending(null);
  };
  return (
    <div className="cc-setting">
      <h3>{ar ? arabic`عمل قديم لم يدخل مشروعه` : "Old work that never went into its project"}</h3>
      <p className="cc-owner-card-note">
        {ar ? arabic`يراجعه مدير المشروع. لا يُضاف شيء أو يُحذف من تلقاء نفسه.` : "The manager of the project looks at it. Nothing is added or deleted by itself."}
      </p>
      <ul className="cc-home-list">
        {projects.map(({ projectId, name, leftOverBranches = 0 }) => (
          <li key={projectId} className="cc-service">
            <span className="cc-answer-text">
              <bdi className="cc-answer-title">{name}</bdi>
              <span className="cc-answer-note" role="status">
                {said?.projectId === projectId
                  ? said.text[locale]
                  : countOf(leftOverBranches, ar, { one: arabic`عمل واحد`, two: arabic`عملان`, few: arabic`أعمال`, many: arabic`عملاً`, hundred: arabic`عمل`, en: ["task", "tasks"] })}
              </span>
            </span>
            <button type="button" className="cc-quiet-btn" disabled={sending !== null} aria-label={ar ? arabic`أرسل القائمة إلى مدير ${isolated(name)}` : `Send the list to the manager of ${isolated(name)}`} onClick={() => void send(projectId)}>
              {sending === projectId ? (ar ? arabic`تُرسل…` : "Sending…") : ar ? arabic`ذكّر المدير` : "Remind the manager"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
