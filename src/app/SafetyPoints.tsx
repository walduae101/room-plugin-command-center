import { useEffect, useId, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import {
  safetyPointTime,
  safetyProblemText,
  safetyReasonText,
  type BoardSnapshot,
  type ProjectMemory,
  type SafetyPoint,
  type SafetyProblem,
  type SourceGaps,
} from "../shared/ui-model";
import { applySnapshot } from "./store";
import { countOf, FirstFew, Fold, useSettled } from "./ui";
import { arabic } from "../shared/arabic";

type SafetyProps = {
  projectId: string;
  memory: ProjectMemory | null;
  locale: "ar" | "en";
};

const FIRST_POINTS = 6;

function useSafetyActions(projectId: string, ar: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState<"save" | "git" | "restore" | null>(null);
  const run = async (
    what: "save" | "git" | "restore",
    call: () => Promise<{ ok: boolean; message: string; snapshot: BoardSnapshot; problem?: SafetyProblem }>,
  ) => {
    setBusy(what);
    try {
      const res = await call();
      applySnapshot(res.snapshot);
      if (res.ok) toast.success(res.message);
      else if (res.problem === "still_saving") toast.info(res.message);
      else toast.error(res.message);
    } catch {
      // Cloudroom gives up on a slow request while the work goes on, so this must not sound like a failure.
      toast.error(
        ar
          ? arabic`لم يصل رد. ربما ما زال العمل مستمراً: عُد إلى هنا بعد قليل لترى النتيجة.`
          : "No answer came. The work may still be going on: come back here in a moment to see the result.",
      );
    } finally {
      setBusy(null);
    }
  };
  return {
    busy,
    save: () => run("save", () => rpc.call("createProjectSafetyCheckpoint", { projectId, reason: "owner_manual" })),
    makeRepository: () => run("git", () => rpc.call("createProjectGitRepository", { projectId })),
    restore: ({ store, id }: SafetyPoint) =>
      run("restore", () => rpc.call("restoreProjectSafetyPoint", { projectId, store, pointId: id })),
  };
}

type Actions = ReturnType<typeof useSafetyActions>;

const USE_GIT = { ar: arabic`استعمل Git لهذا المشروع`, en: "Use Git for this project" };
const WHAT_GIT_DOES = {
  ar: arabic`يحفظ Git كل تغيير في الملفات، ويعطي كل وكيل نسخته الخاصة منها.`,
  en: "Git keeps every change to the files and gives each agent a copy of its own.",
};

/** On the project page: why there is no current safety copy, behind one quiet line. */
export function SafetyNotice({ projectId, memory, locale }: SafetyProps) {
  const ar = locale === "ar";
  const actions = useSafetyActions(projectId, ar);
  const problem = memory?.safetyProblem;
  if (!problem) return null;
  const mayUseGit = memory.safetyStore !== "git" && problem !== "git_missing" && !memory.safetyGaps;
  const hasOlder = memory.checkpointCreatedAt !== null;
  return (
    <Fold label={ar ? arabic`لا توجد نسخة احتياطية${hasOlder ? arabic` حديثة` : ""}` : `No ${hasOlder ? "current " : ""}backup`}>
      <p className="cc-owner-card-note">
        {safetyProblemText(problem, ar)} {ar ? arabic`يستمر العمل دونها.` : "Work goes on without it."}
        {mayUseGit ? ` ${WHAT_GIT_DOES[locale]}` : null}
      </p>
      <div className="cc-other-ways">
        {mayUseGit ? (
          <button type="button" className="cc-other-btn" disabled={actions.busy !== null} onClick={() => void actions.makeRepository()}>
            {actions.busy === "git" ? (ar ? arabic`لحظة…` : "One moment…") : USE_GIT[locale]}
          </button>
        ) : null}
        <button type="button" className="cc-other-btn" disabled={actions.busy !== null} onClick={() => void actions.save()}>
          {actions.busy === "save" ? (ar ? arabic`جارٍ الحفظ…` : "Saving…") : ar ? arabic`احفظ نسخة الآن` : "Save a copy now"}
        </button>
      </div>
    </Fold>
  );
}

const MOST_FOLDERS = 5;

/** Of a folder that is too large for a whole copy: what a copy of it holds, and by name what it does not. */
function NotInCopy({ gaps: { folders, noRoom, tooLarge }, ar }: { gaps: SourceGaps; ar: boolean }) {
  const files = (n: number) => countOf(n, ar, { one: arabic`ملف واحد`, two: arabic`ملفان`, few: arabic`ملفات`, many: arabic`ملفاً`, hundred: arabic`ملف`, en: ["file", "files"] });
  const without = [
    tooLarge > 0 && (ar ? arabic`${files(tooLarge)} فوق 100 MB` : `${files(tooLarge)} over 100 MB`),
    noRoom > 0 && (ar ? arabic`${files(noRoom)} من الصور والأصوات والمقاطع الكبيرة لم يبقَ لها مكان` : `${files(noRoom)} of large pictures, sounds and videos that had no room left`),
  ].filter(Boolean);
  return (
    <div className="cc-setting">
      <p className="cc-owner-card-note">
        {ar
          ? arabic`هذا المجلد كبير، فتُحفظ منه نسخة كل يوم فيها الشيفرة والنصوص والإعدادات والصور والأصوات. ملفات الأسرار ليست فيها.`
          : "This folder is large, so a copy is saved every day with its code, texts, settings, pictures and sounds. Secret files are not in it."}
        {without.length > 0 ? ` ${ar ? arabic`خارجها أيضاً: ${without.join(arabic`، و`)}.` : `Also left out: ${without.join(", and ")}.`}` : null}
      </p>
      {folders.length > 0 ? (
        <>
          <p className="cc-owner-card-note">{ar ? arabic`مجلدات نتائج ونسخ جاهزة لا تُنسخ صورها وملفاتها الكبيرة:` : "Folders of results and finished builds, whose pictures and large files are not copied:"}</p>
          <FirstFew items={folders} most={MOST_FOLDERS} ar={ar}>
            {(some) => (
              <ul className="cc-names">
                {some.map((folder) => (
                  <li key={folder}>
                    <bdi dir="ltr">{folder}</bdi>
                  </li>
                ))}
              </ul>
            )}
          </FirstFew>
        </>
      ) : null}
    </div>
  );
}

/** With what the team knows: the newest point, a button for another one, and the way back to an earlier state. */
export function SafetyPoints({ projectId, memory, locale, agentWorking }: SafetyProps & { agentWorking: boolean }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const actions = useSafetyActions(projectId, ar);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [points, setPoints] = useState<SafetyPoint[] | null>(null);
  const [problem, setProblem] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!open) return;
    let current = true;
    rpc.call("listProjectSafetyPoints", { projectId }).then(
      (res) => {
        if (!current) return;
        setPoints(res.points);
        setProblem(res.error ?? "");
      },
      () => {
        if (current) setProblem(ar ? arabic`تعذّرت قراءة نقاط الأمان.` : "The safety points could not be read.");
      },
    );
    return () => {
      current = false;
    };
    // `rpc` is new on every render; a new point or a finished restore is what changes the list.
  }, [open, projectId, memory?.checkpointRef, round, ar]);

  const restore = async (point: SafetyPoint) => {
    await actions.restore(point);
    setAsking(null);
    setRound((n) => n + 1);
  };
  const keyOf = (point: SafetyPoint) => `${point.store}/${point.id}`;
  // The second tap of a finger must not land on the yes that came under it.
  const settled = useSettled(asking ?? "");

  const list = (some: readonly SafetyPoint[]) => (
    <ul className="cc-home-list" onClickCapture={settled}>
      {some.map((point) => {
        const key = keyOf(point);
        const time = safetyPointTime(point.createdAt, ar);
        return (
          <li key={key} className={asking === key ? "cc-lesson" : "cc-service"}>
            <span className="cc-answer-text">
              <span className="cc-answer-title">{time}</span>
              <span className="cc-answer-note">
                {safetyReasonText(point.reason, ar)}
                {point.store === "private" ? (ar ? arabic`، محفوظة في مجلد Executive Center` : ", kept in Executive Center's folder") : ""}
              </span>
            </span>
            {asking === key ? (
              <>
                <p className="cc-owner-card-note">
                  {ar
                    ? arabic`تعود ملفات المشروع كما كانت في هذا الوقت. تُحفظ الحالة الحالية أولًا، وتبقى الملفات التي أُنشئت لاحقًا.`
                    : "The project's files go back to how they were at this time. The present state is saved first, and files created later stay."}
                  {agentWorking && memory?.safetyStore === "private"
                    ? ar
                      ? arabic` يعمل وكيل في هذا المجلد الآن وقد يغيّر الملفات مجددًا.`
                      : " An agent is working in this folder right now and may change files again."
                    : ""}
                </p>
                <div className="cc-answers cc-answers-even">
                  <button type="button" className="cc-answer-btn cc-answer-danger" disabled={actions.busy !== null} onClick={() => void restore(point)}>
                    {actions.busy === "restore" ? (ar ? arabic`لحظة…` : "One moment…") : ar ? arabic`نعم، أعد الملفات` : "Yes, bring them back"}
                  </button>
                  <button type="button" className="cc-answer-btn" autoFocus disabled={actions.busy !== null} onClick={() => setAsking(null)}>
                    {ar ? arabic`رجوع` : "Back"}
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className="cc-quiet-btn"
                aria-label={ar ? arabic`استرجاع ${time}` : `Restore ${time}`}
                disabled={actions.busy !== null}
                onClick={() => setAsking(key)}
              >
                {ar ? arabic`استرجاع` : "Restore"}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );

  const newest = memory?.checkpointRef && memory.checkpointCreatedAt ? safetyPointTime(memory.checkpointCreatedAt, ar) : null;
  const none = ar ? arabic`لا توجد نقطة أمان بعد.` : "No safety point yet.";
  return (
    <Fold
      label={ar ? arabic`نقاط الأمان` : "Safety points"}
      now={newest ? `${ar ? arabic`الأحدث` : "Newest"}: ${newest}` : none}
      open={open}
      onToggle={() => setOpen((was) => !was)}
    >
      <button type="button" className="cc-answer-btn" disabled={actions.busy !== null} onClick={() => void actions.save()}>
        {actions.busy === "save" ? (ar ? arabic`جارٍ الحفظ…` : "Saving…") : ar ? arabic`احفظ نقطة أمان` : "Save a safety point"}
      </button>
      {memory?.safetyGaps ? <NotInCopy gaps={memory.safetyGaps} ar={ar} /> : null}
      {memory?.safetyStore === "private" && memory.safetyProblem !== "git_missing" && !memory.safetyGaps ? (
        <div className="cc-setting">
          <p className="cc-owner-card-note">{WHAT_GIT_DOES[locale]}</p>
          <button type="button" className="cc-answer-btn" disabled={actions.busy !== null} onClick={() => void actions.makeRepository()}>
            {actions.busy === "git" ? (ar ? arabic`لحظة…` : "One moment…") : USE_GIT[locale]}
          </button>
        </div>
      ) : null}
      {problem ? (
        <p className="cc-setting-failed" role="alert">
          {problem}
        </p>
      ) : null}
      {!points && !problem ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`لحظة…` : "One moment…"}
        </p>
      ) : null}
      {points && points.length > 0 ? (
        <div className="cc-setting" role="group" aria-labelledby={id}>
          <span id={id} className="cc-form-label">
            {ar ? arabic`العودة إلى حالة سابقة` : "Go back to an earlier state"}
          </span>
          <FirstFew items={points} most={FIRST_POINTS} ar={ar}>
            {list}
          </FirstFew>
        </div>
      ) : null}
    </Fold>
  );
}
