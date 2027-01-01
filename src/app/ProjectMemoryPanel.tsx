import { useEffect, useId, useState, type ReactNode } from "react";
import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Press } from "../shared/press-order";
import { FIELD_LIMITS } from "../shared/field-limits";
import { resolveTextDir, type BoardLocale, type LessonRuleKind, type LessonTriggerKind, type ProjectLesson, type ProjectMemory } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { LimitNote } from "./LimitNote";
import { isPlain, memoryForHim, type MemoryLine } from "./memory-words";
import { NOT_DELETED } from "./owner-errors";
import { SafetyPoints } from "./SafetyPoints";
import { Setting, useSavedSetting } from "./saved-setting";
import { countOf, FirstFew, Fold, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

/** More than these are behind one line. */
const MOST = 4;

type ProjectMemoryPanelProps = {
  projectId: string;
  memory: ProjectMemory | null;
  lessons?: readonly ProjectLesson[];
  locale: BoardLocale;
  /** An agent of this project is at work right now. */
  agentWorking?: boolean;
};

/** His rules for a project, what the team knows from the chats before, what it has learned since, and its safety points. */
export function ProjectMemoryPanel({ projectId, memory, lessons = [], locale, agentWorking = false }: ProjectMemoryPanelProps) {
  return (
    <>
      <Rules projectId={projectId} saved={memory?.pinnedOwnerRules ?? ""} locale={locale} />
      <FromChats projectId={projectId} memory={memory} locale={locale} />
      <Lessons projectId={projectId} lessons={lessons} locale={locale} />
      <SafetyPoints projectId={projectId} memory={memory} locale={locale} agentWorking={agentWorking} />
    </>
  );
}

function Rules({ projectId, saved, locale }: { projectId: string; saved: string; locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const id = useId();
  const [text, setText] = useState(saved);
  const [saving, setSaving] = useState(false);
  const at = `${projectId} rules`;

  useEffect(() => {
    setText(saved);
  }, [projectId, saved]);

  const write = (pinnedOwnerRules: string, press: Press) => rpc.call("updateProjectMemoryRules", { projectId, pinnedOwnerRules, press });
  const keep = async () => {
    setSaving(true);
    await save(at, (press) => write(text, press), (_, press) => write(saved, press));
    setSaving(false);
  };

  return (
    <Setting at={at}>
      <label className="cc-form-label" htmlFor={id}>
        {ar ? arabic`قواعدك لهذا المشروع` : "Your rules for this project"}
      </label>
      <textarea
        id={id}
        className="cc-field cc-rules-field"
        rows={6}
        placeholder={ar ? arabic`مثل: أبقِ نظام الدفع كما هو، ولا تغيّر الشريط الجانبي.` : "Like: keep the payments as they are, and do not change the sidebar."}
        maxLength={FIELD_LIMITS.projectRules}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <LimitNote value={text} max={FIELD_LIMITS.projectRules} ar={ar} />
      {text === saved ? null : (
        <button type="button" className="cc-answer-btn" disabled={saving} onClick={() => void keep()}>
          {ar ? arabic`احفظ القواعد` : "Save the rules"}
        </button>
      )}
    </Setting>
  );
}

function FromChats({ projectId, memory, locale }: { projectId: string; memory: ProjectMemory | null; locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const act = boardAction(ar);
  const [reading, setReading] = useState(false);
  const chats = memory?.sourceThreads ?? [];
  const lists = (
    [
      [ar ? arabic`ما أُنجز` : "What is done", memory?.achievedWork],
      [ar ? arabic`ما تفضّله` : "What you prefer", memory?.userPreferences],
      [ar ? arabic`ما يجب ألّا يتعطّل` : "What must not break", memory?.doNotBreak],
      [ar ? arabic`كيف بُني المشروع` : "How the project is built", memory?.architectureNotes],
    ] as const
  ).map(([name, lines]) => ({ name, ...memoryForHim(lines ?? [], locale) }));
  const known = lists.filter(({ plain }) => plain.length > 0);
  const technical = lists.filter((list) => list.technical.length > 0);
  const count = (n: number) => countOf(n, ar, { one: arabic`محادثة واحدة`, two: arabic`محادثتين`, few: arabic`محادثات`, many: arabic`محادثة`, en: ["chat", "chats"] });

  const readAgain = async () => {
    setReading(true);
    await act(() => rpc.call("syncProjectMemory", { projectId, force: true }), {
      failed: { ar: arabic`تعذّرت قراءة المحادثات. حاول مرة أخرى.`, en: "Could not read the chats. Please try again." },
      done: (res) => (ar ? arabic`قرأ الفريق ${count(res.memory.sourceThreads.length)}.` : `The team has read ${count(res.memory.sourceThreads.length)}.`),
    });
    setReading(false);
  };

  return (
    <Fold
      label={ar ? arabic`محادثاتك السابقة` : "Your earlier chats"}
      now={
        chats.length > 0
          ? ar
            ? arabic`قرأ الفريق ${count(chats.length)} ليعرف ما أُنجز وما تفضّله.`
            : `The team has read ${count(chats.length)} to know what is done and what you prefer.`
          : ar
            ? arabic`لم يقرأها الفريق بعد.`
            : "The team has not read them yet."
      }
    >
      <button type="button" className="cc-answer-btn" disabled={reading} onClick={() => void readAgain()}>
        {reading ? (ar ? arabic`يقرأ…` : "Reading…") : chats.length > 0 ? (ar ? arabic`اقرأها من جديد` : "Read them again") : ar ? arabic`اقرأها الآن` : "Read them now"}
      </button>
      {known.map(({ name, plain }) => (
        <Named key={name} name={name}>
          <FirstFew items={plain} most={MOST} ar={ar}>
            {(some) => <Remembered lines={some} />}
          </FirstFew>
        </Named>
      ))}
      {chats.length > 0 ? (
        <Named name={ar ? arabic`المحادثات` : "The chats"}>
          <div className="cc-other-ways">
            {chats.map((chat) => (
              <button key={chat.threadId} type="button" className="cc-other-btn" onClick={() => navigate.toThread(chat.threadId, { split: true })}>
                <span className="cc-answer-text" dir={resolveTextDir(chat.title, locale)}>
                  {chat.title}
                </span>
              </button>
            ))}
          </div>
        </Named>
      ) : null}
      {technical.length > 0 ? (
        <Fold label={ar ? arabic`التفاصيل التقنية` : "Technical details"}>
          {technical.map((list) => (
            <Named key={list.name} name={list.name}>
              <Remembered lines={list.technical.map((text) => ({ text }))} />
            </Named>
          ))}
        </Fold>
      ) : null}
    </Fold>
  );
}

function Remembered({ lines }: { lines: readonly MemoryLine[] }) {
  return (
    <ul className="cc-open-points cc-owner-card-note">
      {lines.map(({ text, note }, i) => (
        <li key={i}>
          <OwnDir>{text}</OwnDir>
          {note ? <span className="cc-answer-note">{note}</span> : null}
        </li>
      ))}
    </ul>
  );
}

function Named({ name, children }: { name: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="cc-setting" role="group" aria-labelledby={id}>
      <span id={id} className="cc-form-label">
        {name}
      </span>
      {children}
    </div>
  );
}

/** What had happened when the team learned it. */
const HAPPENED: Record<LessonTriggerKind, readonly [ar: string, en: string]> = {
  critic_revise: [arabic`أُعيد عمل بعد مراجعته`, "Work was sent back after its review"],
  owner_revision: [arabic`طلبت تعديلاً`, "You asked for a change"],
  escalation: [arabic`احتاج عمل إلى مساعدة`, "Work needed help"],
  loop_guard: [arabic`تعثّر عمل ولم يتقدّم`, "Work was stuck"],
  harness_fail: [arabic`لم ينجح فحص عمل`, "A check of the work failed"],
  manual: [arabic`أخبرت الفريق به`, "You told the team"],
};

/** What went wrong in the work that a rule comes from. */
const WENT_WRONG: Record<LessonRuleKind, readonly [ar: string, en: string]> = {
  proof: [arabic`لم يظهر أن العمل تم`, "The work was not shown to be done"],
  unfinished: [arabic`بقي جزء من المطلوب`, "A part was missing"],
  untried: [arabic`لم يُجرَّب كما سيُستعمل`, "It was not tried the way it is used"],
  failure_path: [arabic`نُسيت حالة خطأ`, "A case that can fail was forgotten"],
  broke_other: [arabic`تعطّل شيء كان يعمل`, "Something that had worked broke"],
  scope: [arabic`خرج العمل عن المطلوب`, "The work was not what was asked"],
  mixed_up: [arabic`تداخل عمل مع آخر`, "Work got mixed up"],
  look: [arabic`الشكل لم يكن مناسباً`, "The look was not right"],
  stuck: [arabic`تعثّر عمل ولم يتقدّم`, "Work was stuck"],
};

/** His own words, or a lesson he can read. The guard against loops writes down commands for the agents. */
const isForHim = ({ triggerKind, rule, antiPattern, fixPattern }: ProjectLesson): boolean =>
  triggerKind === "manual" || (rule !== undefined && isPlain(antiPattern)) || (triggerKind !== "loop_guard" && isPlain(antiPattern) && isPlain(fixPattern));

/** What the team does differently since something went wrong. He can strike one out, and tell it more himself. */
function Lessons({ projectId, lessons, locale }: { projectId: string; lessons: readonly ProjectLesson[]; locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const [wrong, setWrong] = useState("");
  const [right, setRight] = useState("");
  const at = `${projectId} lessons`;
  const forHim = lessons.filter(isForHim);
  const technical = lessons.filter((lesson) => !isForHim(lesson));
  const atNew = `${projectId} new lesson`;

  const pin = (id: string, pinned: boolean) =>
    save(at, (press) => rpc.call("toggleProjectLessonPin", { id, pinned, press }), (_, press) => rpc.call("toggleProjectLessonPin", { id, pinned: !pinned, press }), {
      touches: [at, id],
    });
  const strike = ({ id, scopePaths, antiPattern, fixPattern, pinned }: ProjectLesson) =>
    save(
      at,
      (press) => rpc.call("deleteProjectLesson", { id, press }),
      (_, press) => rpc.call("addProjectLesson", { projectId, scopePaths, antiPattern, fixPattern, pinned, press }),
      { touches: [at, id], otherwise: NOT_DELETED },
    );
  const add = async () => {
    const antiPattern = wrong.trim();
    const fixPattern = right.trim();
    if (!antiPattern || !fixPattern) return;
    const there = new Set(lessons.map((l) => l.id));
    let id: string | undefined;
    const saved = await save(
      atNew,
      async (press) => {
        const answer = await rpc.call("addProjectLesson", { projectId, antiPattern, fixPattern, pinned: true, press });
        id = answer.snapshot.projectLessons?.find((l) => l.projectId === projectId && !there.has(l.id))?.id;
        return answer;
      },
      async (_, press) => (id ? await rpc.call("deleteProjectLesson", { id, press }) : {}),
    );
    if (!saved) return;
    setWrong("");
    setRight("");
  };

  const list = (some: readonly ProjectLesson[]) => (
    <ul className="cc-home-list">
      {some.map((lesson) => {
        const { id, triggerKind, rule, antiPattern, fixPattern, hitCount, pinned } = lesson;
        const pinAct = pinned ? (ar ? arabic`عند الحاجة فقط` : "Only when needed") : ar ? arabic`ذكّر الفريق به دائماً` : "Always remind the team";
        const removeAct = ar ? arabic`احذفه` : "Remove";
        const times = hitCount > 1 ? countOf(hitCount, ar, { one: arabic`مرة`, two: arabic`مرتين`, few: arabic`مرات`, many: arabic`مرة`, en: ["time", "times"] }) : null;
        return (
          <li key={id} className="cc-lesson">
            <span className="cc-answer-text">
              <span className="cc-answer-title">
                {(rule ? WENT_WRONG[rule] : HAPPENED[triggerKind])[ar ? 0 : 1]}
                {times ? ` (${times})` : null}
              </span>
              <span className="cc-answer-note">
                <OwnDir>{antiPattern}</OwnDir>
              </span>
              {rule && isForHim(lesson) ? null : (
                <span className="cc-answer-note">
                  {ar ? arabic`الحل: ` : "What helps: "}
                  <OwnDir>{fixPattern}</OwnDir>
                </span>
              )}
              {pinned ? <span className="cc-answer-note">{ar ? arabic`يُذكَّر به الفريق مع كل عمل.` : "The team is reminded of it with every task."}</span> : null}
            </span>
            <div className="cc-other-row">
              <button type="button" className="cc-quiet-btn" aria-label={`${pinAct}: ${antiPattern}`} onClick={() => void pin(id, !pinned)}>
                {pinAct}
              </button>
              <button type="button" className="cc-quiet-btn" aria-label={`${removeAct}: ${antiPattern}`} onClick={() => void strike(lesson)}>
                {removeAct}
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );

  return (
    <Fold
      label={ar ? arabic`دروس الفريق` : "Lessons of the team"}
      now={
        lessons.length > 0
          ? countOf(lessons.length, ar, { one: arabic`درس واحد`, two: arabic`درسان`, few: arabic`دروس`, many: arabic`درساً`, hundred: arabic`درس`, en: ["lesson", "lessons"] })
          : ar
            ? arabic`لا شيء بعد. يتعلّم الفريق عندما يُعاد عمل أو يتعثّر.`
            : "Nothing yet. The team learns when work is sent back or gets stuck."
      }
    >
      {lessons.length > 0 ? (
        <Setting at={at}>
          {forHim.length > 0 ? (
            <FirstFew items={forHim} most={MOST} ar={ar}>
              {list}
            </FirstFew>
          ) : null}
          {technical.length > 0 ? (
            <Fold label={ar ? arabic`التفاصيل التقنية` : "Technical details"}>
              <FirstFew items={technical} most={MOST} ar={ar}>
                {list}
              </FirstFew>
            </Fold>
          ) : null}
        </Setting>
      ) : null}
      <Setting at={atNew}>
        <form
          className="cc-setting"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <LessonField name={ar ? arabic`ما الخطأ؟` : "What goes wrong?"} value={wrong} onChange={setWrong} ar={ar} />
          <LessonField name={ar ? arabic`وما الصواب؟` : "What should it do?"} value={right} onChange={setRight} ar={ar} />
          <button type="submit" className="cc-answer-btn" disabled={!wrong.trim() || !right.trim()}>
            {ar ? arabic`أخبر الفريق` : "Tell the team"}
          </button>
        </form>
      </Setting>
    </Fold>
  );
}

function LessonField({ name, value, onChange, ar }: { name: string; value: string; onChange: (next: string) => void; ar: boolean }) {
  return (
    <div className="cc-setting">
      <label className="cc-setting">
        <span className="cc-form-label">{name}</span>
        <input className="cc-field" dir="auto" maxLength={FIELD_LIMITS.lessonText} value={value} onChange={(e) => onChange(e.target.value)} />
      </label>
      <LimitNote value={value} max={FIELD_LIMITS.lessonText} ar={ar} field={name} />
    </div>
  );
}
