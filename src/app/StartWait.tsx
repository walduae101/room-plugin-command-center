import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "./toast";
import { classifyOwnerBusinessGate, ownerGateReason, plainTitle, taskName, type ConfirmedMatter } from "../shared/governance-policy";
import { ownerTime, resolveTextDir, type BoardLocale, type TaskItem } from "../shared/ui-model";
import { holdAct, type Rpc } from "./board-action";
import { ModalPortal } from "./ModalPortal";
import { NOT_SENT, NOT_STARTED, ownerErrorText } from "./owner-errors";
import { applySnapshot, getUiState } from "./store";
import { useSettled } from "./ui";
import { arabic } from "../shared/arabic";

/** Why a queued task has no agent yet, with the time of the next try. Null for any other task. */
export function startWaitText(task: TaskItem, ar: boolean, now = Date.now()): string | null {
  const wait = task.stage === "backlog" ? task.startWait : null;
  if (!wait) return null;
  const reason = ar ? wait.ar : wait.en;
  const isPutOff = wait.code === "held";
  // Every other reason ends by itself in a moment or names its time.
  if ((!isPutOff && wait.code !== "start_failed") || !wait.retryAt || wait.retryAt <= now) return reason;
  const time = ownerTime(wait.retryAt, now, ar ? "ar" : "en");
  const next = isPutOff ? (ar ? arabic`تُستأنف` : "goes on at") : ar ? arabic`المحاولة التالية` : "next try at";
  return `${reason} (${next} ${time})`;
}

export const STARTS_LATER = { ar: arabic`ينتظر دوره ويبدأ وحده`, en: "It waits its turn and starts by itself" };

type Asked = { task: TaskItem; gate: ConfirmedMatter; ar: boolean; answer: (yes: boolean) => void };
let asked: Asked | null = null;
/** The places that can show the question: the page, and the part of Cloudroom that is always there. The first one does. */
let places: object[] = [];
const watchers = new Set<() => void>();
const changed = () => watchers.forEach((redraw) => redraw());
const watch = (redraw: () => void) => {
  watchers.add(redraw);
  return () => void watchers.delete(redraw);
};
const answerWith = (yes: boolean) => {
  const was = asked;
  asked = null;
  changed();
  was?.answer(yes);
};

/** His second word before work about money, the public, keys, the law or the launch starts. */
function isWanted(taskId: string, ar: boolean): Promise<boolean> {
  const task = getUiState().snapshot.tasks.find((t) => t.id === taskId);
  const gate = task ? classifyOwnerBusinessGate(task).category : "none";
  if (!task || gate === "none") return Promise.resolve(true);
  if (places.length === 0) {
    toast.info(ar ? arabic`هذا العمل يحتاج تأكيدك. ابدأه من صفحة Executive Center.` : "This work needs your confirmation. Start it on the page of Executive Center.");
    return Promise.resolve(false);
  }
  answerWith(false);
  return new Promise((answer) => {
    asked = { task, gate, ar, answer };
    changed();
  });
}

/** Shows the question of `startTask`, wherever the button was. */
export function StartQuestion() {
  const [place] = useState(() => ({}));
  useEffect(() => {
    places = [...places, place];
    changed();
    return () => {
      places = places.filter((other) => other !== place);
      if (places.length === 0) answerWith(false);
      else changed();
    };
  }, [place]);
  const question = useSyncExternalStore(watch, () => (places[0] === place ? asked : null));
  // The second tap of a finger must not land on the yes that came under it.
  const settled = useSettled(question?.task.id ?? "");
  if (!question) return null;
  const { task, gate, ar } = question;
  const locale: BoardLocale = ar ? "ar" : "en";
  const name = taskName(task);
  const title = plainTitle(task.title);
  return (
    <ModalPortal open onClose={() => answerWith(false)}>
      <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"} onClickCapture={settled}>
        <div className="cc-sheet" role="alertdialog" aria-modal="true">
          <h2 className="cc-status-sentence">{ar ? arabic`تبدأ هذا العمل؟` : "Start this work?"}</h2>
          <p className="cc-confirm-what">
            <bdi dir={resolveTextDir(name, locale)}>{name}</bdi>
          </p>
          {/* A short name may hide what is paid or published. */}
          {name === title ? null : (
            <p className="cc-owner-card-note">
              <bdi dir={resolveTextDir(title, locale)}>{title}</bdi>
            </p>
          )}
          <p className="cc-owner-card-note">{ownerGateReason(gate, ar)}</p>
          <div className="cc-answers cc-answers-even">
            <button type="button" className="cc-answer-btn" onClick={() => answerWith(true)}>
              {ar ? arabic`نعم، ابدأ العمل` : "Yes, start the work"}
            </button>
            <button type="button" className="cc-answer-btn" data-cc-autofocus onClick={() => answerWith(false)}>
              {ar ? arabic`رجوع` : "Back"}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

/**
 * Starts the task's agent on the owner's click, after a second question where it is one of his five matters.
 * Says that it started, or that it waits and why. `asked`: the button has asked him that question itself.
 */
export async function startTask(
  rpc: Rpc,
  taskId: string,
  ar: boolean,
  { force = true, asked: wasAsked = false }: { force?: boolean; asked?: boolean } = {},
): Promise<void> {
  if (!wasAsked && !(await isWanted(taskId, ar))) return;
  try {
    const { snapshot } = await rpc.call("dispatchTask", { taskId, force });
    applySnapshot(snapshot);
    const task = snapshot.tasks.find((t) => t.id === taskId);
    if (task?.stage === "doing") {
      toast.success(ar ? arabic`بدأ العمل` : "The work has started");
      return;
    }
    const reason = (task && startWaitText(task, ar)) || undefined;
    toast.info(ar ? STARTS_LATER.ar : STARTS_LATER.en, { description: reason });
  } catch (err) {
    toast.error(ownerErrorText(err, NOT_STARTED, ar));
  }
}

/** Sends the work back with the owner's words, which he can take back for some seconds. */
export async function requestChanges(
  rpc: Rpc,
  taskId: string,
  feedback: string,
  ar: boolean,
): Promise<boolean> {
  return (await holdAct(rpc, { kind: "changes", id: taskId, feedback }, ar, NOT_SENT)) === "held";
}
