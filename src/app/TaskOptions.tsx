import { useId } from "react";
import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { FIELD_LIMITS } from "../shared/field-limits";
import type { OwnerQueueItem } from "../shared/owner-queue";
import { ownName, type AgentSeat, type BoardLocale, type BoardSnapshot, type EvidenceItem, type TaskItem } from "../shared/ui-model";
import { holdAct, isHeld, savingAction } from "./board-action";
import { hasHandedOver } from "./his-wish";
import { NOT_HANDED_OFF, NOT_SAVED, UNDO_FAILED } from "./owner-errors";
import { NamedField } from "./ProjectWindow";
import { Fold, isolated, useKept } from "./ui";
import { arabic } from "../shared/arabic";

export type Way = { label: string; disabled?: boolean; busy?: boolean; onClick: () => void };

/** What he can do, one button beside the other. */
export function Ways({ ways }: { ways: readonly (Way | false | null | undefined)[] }) {
  const offered = ways.filter((way) => way !== false && way != null);
  return offered.length === 0 ? null : (
    <div className="cc-other-ways">
      {offered.map(({ label, disabled, busy, onClick }) => (
        <button key={label} type="button" className="cc-other-btn" disabled={disabled} aria-busy={busy} onClick={() => busy || onClick()}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** What he can do with a piece of work beside the buttons under it. Nothing here needs a specialist. */
export function TaskOptions({
  task,
  seat,
  evidence,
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
  seat: AgentSeat | null;
  evidence: readonly EvidenceItem[];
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
  const save = savingAction(rpc, ar);
  const [own, setOwn] = useKept(`evidence for ${task.id}`, "");
  const ownField = useId();
  const isAgents = task.ownerKind === "agent";
  const unfinished = task.stage !== "done";
  const asks = (...kinds: OwnerQueueItem["kind"][]) => waitsFor.some((kind) => kinds.includes(kind));
  return (
    <Fold label={ar ? arabic`خيارات أخرى` : "More options"}>
      <Ways
        ways={[
          isAgents && unfinished && hasHandedOver(task, evidence) && !answered && !asks("own_step") && {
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
            onClick: () => void save(() => rpc.call("reopenAutoApprovedTask", { taskId: task.id }), UNDO_FAILED),
          },
          task.activeThreadId !== null && {
            label: ar ? arabic`افتح محادثة هذا العمل` : "Open the chat of this work",
            onClick: () => navigate.toThread(task.activeThreadId!, { split: true }),
          },
          seat && onOpenChat && {
            label: ar ? arabic`تحدّث مع ${isolated(ownName(seat.name, ar))}` : `Talk to ${isolated(seat.name)}`,
            onClick: () => onOpenChat(task.projectId, seat.id),
          },
        ]}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const summary = own.trim();
          if (!summary) return;
          void save(() => rpc.call("submitEvidence", { taskId: task.id, summary }), NOT_SAVED).then((saved) => {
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
    </Fold>
  );
}
