import type { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import type { OwnerAct } from "../server/held-actions";
import { heldKey } from "../shared/held-action";
import { nextSubtaskStatus, type BoardSnapshot, type SubtaskItem } from "../shared/ui-model";
import { NOT_DONE, ownerErrorText, type OwnerText } from "./owner-errors";
import { applySnapshot } from "./store";
import { arabic } from "../shared/arabic";

type ActionTexts<T> = {
  /** What the owner reads when it did not work for a reason that has no sentence of its own. */
  failed?: OwnerText;
  /** What the owner reads when it worked. Nothing when the board already shows it. */
  done?: string | ((res: T) => string | null);
  /** The name of the file or link, where several are sent one after the other. */
  about?: string;
};

/** What an answer can say besides its own data. `message` is written for the owner, `error` is not. */
type Outcome = { snapshot?: BoardSnapshot; ok?: boolean; error?: unknown; message?: string };

/**
 * Every action of the owner goes through this: it shows the new board and says in the language of the
 * board when something did not work. It never throws. `null` means that it did not work, so a form
 * keeps what was typed. An answer with `ok: false` did not work either.
 */
export function boardAction(ar: boolean) {
  return async <T extends object>(
    call: () => Promise<T>,
    { failed = NOT_DONE, done, about }: ActionTexts<T> = {},
  ): Promise<T | null> => {
    const tell = (reason: unknown, sentence?: string) => {
      console.warn("[executive-center]", reason);
      const text = sentence || ownerErrorText(reason, failed, ar);
      toast.error(about ? `${text} (${about})` : text);
      return null;
    };
    let res: T;
    try {
      res = await call();
    } catch (err) {
      return tell(err);
    }
    const { snapshot, ok, error, message }: Outcome = res;
    if (snapshot) applySnapshot(snapshot);
    if (ok === false) return tell(error ?? message, message);
    const said = typeof done === "function" ? done(res) : done;
    if (said) toast.success(said);
    return res;
  };
}

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** Like `boardAction`, for a change that may be saved although its answer was lost: then the server's board tells. */
export function savingAction(rpc: Rpc, ar: boolean) {
  const act = boardAction(ar);
  return async <T extends { snapshot: BoardSnapshot }>(call: () => Promise<T>, failed: OwnerText): Promise<T | null> => {
    const res = await act(call, { failed });
    if (res === null) {
      void rpc
        .call("getBoardSnapshot", null)
        .then(({ snapshot }) => applySnapshot(snapshot))
        .catch(() => undefined);
    }
    return res;
  };
}

/** What he presses about one piece of work or one order, with the matter it settles. */
const MATTER_OF = {
  approve: heldKey.review,
  changes: heldKey.review,
  hand_over: heldKey.ownStep,
  step_done: heldKey.step,
  delete_task: heldKey.task,
  give_order: heldKey.order,
} as const;
type TaskAct =
  | Extract<OwnerAct, { kind: "approve" | "changes" }>
  | { kind: "hand_over" | "step_done" | "delete_task" | "give_order"; id: string };

/** He has pressed this already and it is on its way: the strip can still take it back. */
export function isHeld(board: Pick<BoardSnapshot, "heldActions">, kind: TaskAct["kind"], id: string): boolean {
  return Boolean(board.heldActions?.some((held) => held.key === MATTER_OF[kind](id) && held.state !== "failed"));
}

/**
 * An act of the owner that is carried out after some seconds. While it is held nothing is said here: the
 * strip shows it and takes it back. `null` means that it did not get through, so what he typed stays.
 */
export async function holdAct(
  rpc: Rpc,
  act: TaskAct,
  ar: boolean,
  failed: OwnerText,
): Promise<"held" | "taken" | "settled" | "no_proof" | null> {
  try {
    const { outcome, snapshot } = await rpc.call("holdOwnerAction", act);
    applySnapshot(snapshot);
    if (outcome === "taken") {
      toast.info(
        ar
          ? arabic`قررت هذا قبل لحظات، وذلك القرار هو الذي يُنفَّذ.`
          : "You decided this a moment ago, and that decision counts.",
      );
    } else if (outcome === "settled") {
      toast.info(
        ar
          ? arabic`انتهى هذا الأمر من قبل، ولم يبقَ لك فيه شيء.`
          : "This was settled before. Nothing is left for you to do.",
      );
    }
    return outcome;
  } catch (err) {
    // The press may have arrived although its answer got lost: the server's board tells.
    const board = await rpc.call("getBoardSnapshot", null).then((res) => res.snapshot, () => null);
    if (board) applySnapshot(board);
    if (board && isHeld(board, act.kind, act.id)) return "held";
    console.warn("[executive-center]", err);
    toast.error(ownerErrorText(err, failed, ar));
    return null;
  }
}

/** One press moves a step on. What finishes it can be taken back like everything that finishes work. */
export async function moveStep(rpc: Rpc, step: SubtaskItem, ar: boolean): Promise<void> {
  const act = boardAction(ar);
  const status = nextSubtaskStatus(step.status);
  if (status === "done") await holdAct(rpc, { kind: "step_done", id: step.id }, ar, NOT_DONE);
  else await act(() => rpc.call("updateSubtask", { id: step.id, status }));
}
