import { useRef, useState, type SetStateAction } from "react";
import { useRoomNavigate } from "@cloudroom-dev/plugin-sdk/app";
import type { OwnerQueueItem } from "../shared/owner-queue";
import type { BoardLocale, BoardSnapshot } from "../shared/ui-model";
import { AskBox, type ReplyTarget } from "./AskBox";
import { OwnerCards } from "./OwnerCards";

/** The cards of the first page away from it, with the writing box for an answer in his own words. */
export function OwnerMatters({
  items,
  snapshot,
  locale,
  label,
  onOpenTask,
}: {
  items: readonly OwnerQueueItem[];
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  label: string;
  onOpenTask: (taskId: string) => boolean | void;
}) {
  const navigate = useRoomNavigate();
  const [reply, setReply] = useState<ReplyTarget | null>(null);
  /** Led him to the writing box, and has the focus again when he cancels. */
  const opener = useRef<HTMLElement | null>(null);
  const target = reply && items.some((item) => item.key === reply.key) ? reply : null;
  const { gmThreadId } = snapshot;
  return (
    <>
      <OwnerCards
        items={items}
        snapshot={snapshot}
        locale={locale}
        label={label}
        onOpenTask={onOpenTask}
        onReply={(next: SetStateAction<ReplyTarget | null>) => {
          if (next && typeof next === "object") opener.current = document.activeElement as HTMLElement | null;
          setReply(next);
        }}
      />
      {/* Also when the team has settled the card meanwhile: the words he began become a message to the manager. */}
      {reply ? (
        <AskBox
          managerThreadId={gmThreadId}
          target={target}
          onTargetDone={() => {
            setReply((was) => (was === target ? null : was));
            opener.current?.focus();
          }}
          onOpenChat={() => gmThreadId && navigate.toThread(gmThreadId, { split: true })}
          locale={locale}
        />
      ) : null}
    </>
  );
}
