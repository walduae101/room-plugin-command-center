import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { planNight, quietTonight, type NightAbsence } from "../shared/overnight-scope";
import {
  ownerTime,
  pausedProjectLabel,
  type BoardLocale,
  type BoardSnapshot,
  type OvernightMissionState,
  type ProjectProfile,
} from "../shared/ui-model";
import { ResultRows } from "./AllResults";
import { boardAction } from "./board-action";
import { SwitchRow } from "./Choice";
import { openOver } from "./ModalPortal";
import { finishedTonight, Notes, Question, reportOf } from "./NightReport";
import { isOverDayLimit, nightEnd, nightNow, projectsText, RESUMING, worksText } from "./project-now";
import { Sheet } from "./Sheet";
import { useResumedAt } from "./stop-work";
import { applySnapshot } from "./store";
import { Fold, useKept, useSettled } from "./ui";
import { arabic } from "../shared/arabic";

/** The moon in the header. It leads to everything about the night, and it shines while one runs. */
export function NightButton({
  mission,
  locale,
  onOpen,
}: {
  mission: OvernightMissionState | null | undefined;
  locale: BoardLocale;
  onOpen: () => void;
}) {
  const ar = locale === "ar";
  const active = Boolean(mission?.active);
  const name = ar ? arabic`الليل` : "Night";
  const state = active
    ? ar ? arabic`، يعمل حتى ${nightEnd(mission!, ar)}` : `, on until ${nightEnd(mission!, ar)}`
    : mission?.stopped
      ? ar ? arabic`، متوقف` : ", stopped"
      : "";
  return (
    <button
      type="button"
      className={active ? "cc-btn cc-btn-overnight cc-btn-overnight-active" : "cc-btn cc-btn-overnight"}
      aria-haspopup="dialog"
      aria-label={name + state}
      onClick={onOpen}
    >
      <Moon active={active} />
      <span className="cc-overnight-btn-label">{name}</span>
    </button>
  );
}

function Moon({ active }: { active: boolean }) {
  return (
    <svg
      className={active ? "cc-overnight-icon-svg cc-overnight-icon-active" : "cc-overnight-icon-svg"}
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      {active ? (
        <g className="cc-overnight-orbit">
          <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.2" strokeDasharray="16 12" strokeLinecap="round" opacity="0.7" />
        </g>
      ) : null}
      <path
        className="cc-overnight-moon"
        d="M19.2 14.3A7.5 7.5 0 0 1 9.7 4.8a7.5 7.5 0 1 0 9.5 9.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? "0.22" : "0"}
      />
      <circle className="cc-overnight-star cc-overnight-star-a" cx="18.2" cy="6.2" r="1.1" fill="currentColor" />
      <circle className="cc-overnight-star cc-overnight-star-b" cx="14.5" cy="4.2" r="0.75" fill="currentColor" />
    </svg>
  );
}

type Props = {
  snapshot: BoardSnapshot;
  /** Projects with an agent or a manager at work. */
  busyProjectIds: ReadonlySet<string>;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
  /** Leads to the models, where he can sign in or choose. */
  onOpenModels: () => void;
  onOpenReport: () => void;
};

/** Starts a night with one press, shows how it goes, and ends it. */
export function NightSheet({ open, onClose: close, ...props }: Props & { open: boolean; onClose: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const mission = props.snapshot.overnightMission;
  /** What the start had to tell him stands there while it runs. He has read it when he goes on. */
  const onClose = () => {
    if (mission?.active && mission.warnings?.length) {
      rpc.call("markOvernightRead", { what: "warnings" }).then(({ snapshot }) => applySnapshot(snapshot, { source: "rpc" }), () => undefined);
    }
    close();
  };
  return (
    <Sheet open={open} onClose={onClose} title={props.locale === "ar" ? arabic`الليل` : "Night"} locale={props.locale}>
      {open ? (
        mission?.active ? (
          <Running {...props} mission={mission} onOpenTask={(taskId) => openOver(() => props.onOpenTask(taskId), onClose)} />
        ) : mission?.stopped ? (
          <Stopped {...props} mission={mission} />
        ) : (
          <Before {...props} />
        )
      ) : null}
    </Sheet>
  );
}

const HOURS = [4, 5, 6, 7, 8, 9, 10, 11, 12];

/** What he has changed and not started yet. */
type Choices = { hour?: number; off: string[]; also: string[]; mute?: boolean };
const NOTHING_CHOSEN: Choices = { off: [], also: [] };

const NOT_STARTED = { ar: arabic`لم يبدأ الليل. حاول مرة أخرى.`, en: "The night did not start. Please try again." };
const NOT_ENDED = { ar: arabic`لم ينتهِ الليل. حاول مرة أخرى.`, en: "The night did not end. Please try again." };
const NOT_RESUMED = { ar: arabic`لم يُستأنف العمل. حاول مرة أخرى.`, en: "The work did not go on. Please try again." };

function Before({ snapshot, locale, onOpenModels, onOpenReport }: Props) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [chosen, setChosen] = useKept("night choices", NOTHING_CHOSEN);
  const [starting, setStarting] = useKept("night starts", false);
  const choose = (next: Partial<Choices>) => {
    setChosen((was) => ({ ...was, ...next }));
    return Promise.resolve(true);
  };

  /** Only he can sign in, choose a model or pay for one. The rest puts itself right when the night starts. */
  const [needsHim, setNeedsHim] = useState(false);
  useEffect(() => {
    let isHere = true;
    rpc
      .call("runPreflightCheck", {})
      .then(({ needsOwner }) => isHere && setNeedsHim(needsOwner))
      .catch(() => undefined);
    return () => void (isHere = false);
  }, []);
  // The line about it moves the button down, so a press that was on its way must not hit another part.
  const settled = useSettled(String(needsHim));

  const last = snapshot.overnightMission;
  const phone = snapshot.phonePushSettings;
  const hour = chosen.hour ?? Math.min(12, Math.max(4, last?.wakeUpHour ?? phone?.quietEndHour ?? 7));
  const ownQuiet = phone?.quietHoursEnabled ?? false;
  const mute = ownQuiet || (chosen.mute ?? last?.quietHoursEnabled ?? true);
  const quiet = quietTonight(
    { quietHoursEnabled: ownQuiet, quietStartHour: phone?.quietStartHour ?? 23, quietEndHour: phone?.quietEndHour ?? 7 },
    hour,
  );
  const mayRing = !mute && phone?.enabled !== false;
  const clock = (at: number) => {
    const time = new Date().setHours(at, 0, 0, 0);
    return ownerTime(time, time, locale);
  };

  const plan = (includeOthers: boolean) =>
    planNight(snapshot.projects, snapshot.tasks, (p) => isOverDayLimit(snapshot, p), { includeOthers });
  const ready = plan(false);
  const asking = plan(true).onlyTonight;
  const resting = ready.stays.filter(({ because }) => because !== "supervised" && because !== "autopilot_gated");
  const runs = [
    ...ready.runs.filter((p) => !chosen.off.includes(p.projectId)),
    ...asking.filter((p) => chosen.also.includes(p.projectId)),
  ];
  const others = runs.some((p) => asking.includes(p));

  const start = async () => {
    setStarting(() => true);
    const started = await act(
      () =>
        rpc.call("startOvernightMission", {
          projectIds: runs.map((p) => p.projectId),
          includeOthers: others,
          wakeUpHour: hour,
          ...quiet,
          quietHoursEnabled: mute,
        }),
      { failed: NOT_STARTED },
    );
    setStarting(() => false);
    if (started) setChosen(() => NOTHING_CHOSEN);
  };

  const report = <LastReport snapshot={snapshot} ar={ar} onOpen={onOpenReport} />;
  if (ready.runs.length + asking.length === 0) {
    return (
      <>
        <p className="cc-owner-card-note">{nothingToRun(resting.map(({ because }) => because), ar)}</p>
        {report}
      </>
    );
  }
  return (
    <div className="cc-night" onClickCapture={settled}>
      <p className="cc-owner-card-note">
        {mayRing
          ? ar ? arabic`يعمل فريقك وحده حتى الصباح، وقد يرن هاتفك حين يحتاجك.` : "Your team works by itself until the morning, and your phone may ring when it needs you."
          : ar ? arabic`يعمل فريقك وحده حتى الصباح ولا يوقظك.` : "Your team works by itself until the morning and does not wake you."}{" "}
        {ar
          ? arabic`قبل أن يبدأ يحفظ نسخة من كل مشروع ترجع إليها.`
          : "Before it starts, it saves a copy of every project that you can go back to."}
      </p>
      {needsHim ? (
        <p className="cc-night-line">
          <span>{ar ? arabic`لا يقدر فريقك أن يعمل الآن: لا نموذج جاهز.` : "Your team cannot work yet: no model is ready."}</span>
          <button type="button" className="cc-quiet-btn" onClick={onOpenModels}>
            {ar ? arabic`أصلح ذلك` : "Fix this"}
          </button>
        </p>
      ) : null}
      <label className="cc-night-until">
        <span>{ar ? arabic`حتى` : "Until"}</span>
        <select className="cc-field" value={hour} disabled={starting} onChange={(e) => void choose({ hour: Number(e.target.value) })}>
          {HOURS.map((at) => (
            <option key={at} value={at}>
              {clock(at)}
            </option>
          ))}
        </select>
      </label>
      <div className="cc-night-start">
        <button
          type="button"
          className="cc-answer-btn cc-answer-main"
          disabled={runs.length === 0}
          // Not locked: the keyboard must still be here when it did not start.
          aria-disabled={starting}
          onClick={() => void (starting || start())}
        >
          {ar ? arabic`ابدأ الليل` : "Start the night"}
        </button>
        <p className="cc-owner-card-note" role="status">
          {starting
            ? ar ? arabic`يحفظ فريقك نسخة من كل مشروع، ثم يبدأ. قد يستغرق هذا دقيقة.` : "Your team saves a copy of every project, then it starts. This can take a minute."
            : runs.length === 0
              ? ar ? arabic`اختر مشروعاً واحداً على الأقل.` : "Choose at least one project."
              : ar ? arabic`يعمل على ${projectsText(runs.length, ar)}` : `It works on ${projectsText(runs.length, ar)}`}
        </p>
      </div>
      <Fold label={ar ? arabic`المشاريع (${runs.length})` : `Projects (${runs.length})`}>
        {ready.runs.length > 1 ? (
          <button
            type="button"
            className="cc-quiet-btn cc-night-aside"
            disabled={starting}
            onClick={() => void choose(runs.length > 0 ? { off: ready.runs.map((p) => p.projectId), also: [] } : { off: [] })}
          >
            {runs.length > 0 ? (ar ? arabic`ألغِ الاختيار` : "Choose none") : ar ? arabic`اختر الكل` : "Choose all"}
          </button>
        ) : null}
        <Ticks
          projects={ready.runs}
          isOn={(id) => !chosen.off.includes(id)}
          onChange={(id, on) => void choose({ off: on ? chosen.off.filter((one) => one !== id) : [...chosen.off, id] })}
          disabled={starting}
        />
        {asking.length > 0 ? (
          <div className="cc-night-group" role="group" aria-labelledby="cc-night-asking">
            <p id="cc-night-asking" className="cc-owner-card-note">
              {asking.length === 1
                ? ar ? arabic`يسألك عادةً قبل كل عمل. الليلة فقط يعمل وحده.` : "It usually asks you before every task. For this night only, it works by itself."
                : ar ? arabic`تسألك عادةً قبل كل عمل. الليلة فقط تعمل وحدها.` : "These usually ask you before every task. For this night only, they work by themselves."}
            </p>
            <Ticks
              projects={asking}
              isOn={(id) => chosen.also.includes(id)}
              onChange={(id, on) => void choose({ also: on ? [...chosen.also, id] : chosen.also.filter((one) => one !== id) })}
              disabled={starting}
            />
          </div>
        ) : null}
        {resting.length > 0 ? (
          <ul className="cc-night-resting">
            {resting.map(({ project, because }) => (
              <li key={project.projectId}>
                <bdi>{project.name}</bdi>
                <span>{whyResting(project, because, ar)}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </Fold>
      {/* Quiet hours of his own stay on: here is nothing to choose then. */}
      {ownQuiet ? null : (
        <SwitchRow
          title={
            ar
              ? arabic`اكتم هاتفي من ${clock(quiet.quietStartHour)} إلى ${clock(quiet.quietEndHour)}`
              : `Keep my phone quiet from ${clock(quiet.quietStartHour)} to ${clock(quiet.quietEndHour)}`
          }
          on={mute}
          save={(next) => choose({ mute: next })}
        />
      )}
      {report}
    </div>
  );
}

/** Why no night can start, and what he can do about it. */
function nothingToRun(why: readonly NightAbsence[], ar: boolean): string {
  if (why.length === 0) return ar ? arabic`لا يوجد مشروع بعد. أنشئ مشروعاً، ثم ابدأ الليل.` : "There is no project yet. Create one, then start the night.";
  if (why.includes("paused")) {
    return ar ? arabic`أوقفت مشاريعك. استأنف واحداً منها على الأقل، ثم ابدأ الليل.` : "You stopped your projects. Resume at least one of them, then start the night.";
  }
  if (why.includes("limit")) {
    return ar
      ? arabic`نفدت ميزانية اليوم. ارفع الحد اليومي في إعدادات أحد مشاريعك، ثم ابدأ الليل.`
      : "Today's budget is used up. Raise the daily limit in the settings of one of your projects, then start the night.";
  }
  return why.includes("no_work")
    ? ar ? arabic`لا عمل لفريقك الليلة. افتح مشروعاً واكتب ما تريده منه، ثم ابدأ الليل.` : "Your team has nothing to do tonight. Open a project and say what you want from it, then start the night."
    : ar ? arabic`اكتملت كل مشاريعك، فلا عمل لليل.` : "All your projects are finished, so there is nothing to do tonight.";
}

function whyResting(project: ProjectProfile, because: NightAbsence, ar: boolean): string {
  if (because === "completed") return ar ? arabic`اكتمل` : "Finished";
  if (because === "no_work") return ar ? arabic`بلا هدف بعد` : "No goal yet";
  if (because === "limit") return pausedProjectLabel({ pausedByOwner: true, pauseReason: "budget" }, ar);
  if (project.pauseReason === "owner" || project.pauseReason === "all") return ar ? arabic`أوقفته أنت` : "You stopped it";
  return pausedProjectLabel(project, ar);
}

function Ticks({
  projects,
  isOn,
  onChange,
  disabled,
}: {
  projects: readonly ProjectProfile[];
  isOn: (projectId: string) => boolean;
  onChange: (projectId: string, on: boolean) => void;
  disabled: boolean;
}) {
  if (projects.length === 0) return null;
  return (
    <div className="cc-answers">
      {projects.map(({ projectId, name }) => {
        const on = isOn(projectId);
        return (
          <button
            key={projectId}
            type="button"
            role="checkbox"
            aria-checked={on}
            className="cc-answer-btn cc-tick-btn"
            disabled={disabled}
            onClick={() => onChange(projectId, !on)}
          >
            <span className="cc-tick" aria-hidden="true" />
            <bdi>{name}</bdi>
          </button>
        );
      })}
    </div>
  );
}

function LastReport({ snapshot, ar, onOpen }: { snapshot: BoardSnapshot; ar: boolean; onOpen: () => void }) {
  if (!reportOf(snapshot)) return null;
  return (
    <button type="button" className="cc-quiet-btn cc-night-report" onClick={onOpen}>
      {ar ? arabic`تقرير آخر ليلة` : "The report of the last night"}
    </button>
  );
}

/** So long the computer needs at most to confirm that it stays awake. */
const AWAKE_BY_MS = 60_000;

function Running({ mission, snapshot, busyProjectIds, locale, onOpenTask, onOpenReport }: Props & { mission: OvernightMissionState }) {
  const ar = locale === "ar";
  const done = finishedTonight(snapshot);
  const isResuming = useResumedAt(null)[0] > 0 && busyProjectIds.size === 0;
  const until = nightEnd(mission, ar);
  const says = isResuming
    ? RESUMING[locale]
    : nightNow(snapshot, busyProjectIds, ar) ?? (ar ? arabic`الليل مستمر حتى ${until}.` : `The night goes on until ${until}.`);
  const mayNap = !["always", "working"].includes(mission.keepAwakeStatus) && Date.now() - (mission.startedAt ?? 0) > AWAKE_BY_MS;
  return (
    <>
      <p className="cc-status-sentence">
        {says}{" "}
        {done.length === 0
          ? ar ? arabic`لم يُنجز عمل بعد.` : "Nothing is finished yet."
          : ar ? arabic`أُنجز ${worksText(done.length, ar)}.` : `${worksText(done.length, ar)} finished.`}
      </p>
      {mayNap ? (
        <p className="cc-owner-card-note">
          {ar
            ? arabic`قد ينام جهازك فيتوقف العمل. أبقِه موصولاً بالكهرباء، وامنع نومه من إعدادات Cloudroom.`
            : "Your computer may fall asleep, and the work with it. Keep it plugged in, and keep it awake in the settings of Cloudroom."}
        </p>
      ) : null}
      <Notes notes={mission.warnings ?? []} />
      {done.length > 0 ? (
        <section className="cc-home-section" aria-labelledby="cc-night-done">
          <h3 id="cc-night-done" className="cc-list-heading">
            {ar ? arabic`أُنجز مؤخراً` : "Finished recently"}
          </h3>
          <ResultRows results={done.slice(0, 3)} locale={locale} onOpenTask={onOpenTask} />
        </section>
      ) : null}
      <EndNow ar={ar} onEnded={onOpenReport} />
    </>
  );
}

/** He has stopped the work, and the night with it. */
function Stopped({ mission, snapshot, locale, onOpenReport }: Props & { mission: OvernightMissionState }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [asks, setAsks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [, setResumedAt] = useResumedAt(null);
  const settled = useSettled(String(asks));
  const own = snapshot.projects.filter((p) => mission.projectIds.includes(p.projectId) && !p.hidden);
  const end = <EndNow ar={ar} onEnded={onOpenReport} />;
  if (own.length === 0) {
    return (
      <>
        <p className="cc-status-sentence">{ar ? arabic`لم يبق مشروع من مشاريع هذا الليل.` : "No project of this night is left."}</p>
        {end}
      </>
    );
  }
  /** As «استئناف» on his page does it: those he stopped together go on together. */
  const together = snapshot.projects.filter((p) => !p.hidden && p.pausedByOwner && p.pauseReason === "all");
  const asOne = own.some((p) => together.includes(p));
  const overLimit = asOne ? together.every((p) => isOverDayLimit(snapshot, p)) : own.some((p) => isOverDayLimit(snapshot, p));
  const resume = async () => {
    setBusy(true);
    for (const projectId of asOne ? [null] : own.map((p) => p.projectId)) {
      const res = await act(() => rpc.call("pauseOrResumeProject", { projectId, paused: false, stopActive: false }), { failed: NOT_RESUMED });
      if (!res) break;
      setResumedAt(Date.now);
    }
    setBusy(false);
  };
  return (
    <div className="cc-night" onClickCapture={settled}>
      <p className="cc-status-sentence">
        {ar
          ? arabic`أوقفت العمل، فتوقف الليل معه. إن استأنفت أكمل فريقك حتى ${nightEnd(mission, ar)}.`
          : `You stopped the work, and the night with it. If you resume, your team goes on until ${nightEnd(mission, ar)}.`}
      </p>
      {asks ? (
        <Question
          asks={ar ? arabic`أكمل العمل اليوم رغم الحد؟` : "Go on today in spite of the limit?"}
          note={
            ar
              ? arabic`نفدت ميزانية اليوم. إن أكملت الآن صرف فريقك أكثر من الحد الذي وضعته لليوم.`
              : "Today's budget is used up. If you go on now, your team spends more than the limit you set for the day."
          }
          yes={ar ? arabic`نعم، أكمل اليوم` : "Yes, go on today"}
          no={ar ? arabic`رجوع` : "Back"}
          busy={busy}
          onYes={() => void resume()}
          onNo={() => setAsks(false)}
        />
      ) : (
        <button
          type="button"
          className="cc-answer-btn cc-answer-main"
          disabled={busy}
          onClick={() => (overLimit ? setAsks(true) : void resume())}
        >
          {ar ? arabic`استئناف` : "Resume"}
        </button>
      )}
      {end}
    </div>
  );
}

/** Ends the night before its time. The work goes on, and the report is there. */
export function useEndNight(ar: boolean, onEnded: () => void) {
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [busy, setBusy] = useState(false);
  const end = async () => {
    setBusy(true);
    const ended = await act(() => rpc.call("stopOvernightMission", { generateHandover: true }), { failed: NOT_ENDED });
    setBusy(false);
    if (ended) onEnded();
  };
  return { end, busy };
}

/** Quiet, and asks once. */
function EndNow({ ar, onEnded }: { ar: boolean; onEnded: () => void }) {
  const [asks, setAsks] = useState(false);
  const { end, busy } = useEndNight(ar, onEnded);
  const settled = useSettled(String(asks));
  return (
    <div className="cc-night-end" onClickCapture={settled}>
      {asks ? (
        <Question
          asks={ar ? arabic`أأنهي الليل الآن؟` : "End the night now?"}
          note={ar ? arabic`يستمر العمل، وتعود إعداداتك كما كانت.` : "The work goes on, with your own settings."}
          yes={ar ? arabic`نعم، أنهِه` : "Yes, end it"}
          no={ar ? arabic`رجوع` : "Back"}
          busy={busy}
          onYes={() => void end()}
          onNo={() => setAsks(false)}
        />
      ) : (
        <button type="button" className="cc-quiet-btn" onClick={() => setAsks(true)}>
          {ar ? arabic`أنهِ الليل الآن` : "End the night now"}
        </button>
      )}
    </div>
  );
}
