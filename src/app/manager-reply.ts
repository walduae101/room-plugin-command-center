import type { useSdk } from "@cloudroom-dev/plugin-sdk/app";
import { partForHim } from "../shared/plain-answer";
import { markdownToPlainText } from "../shared/ui-model";

type ChatEvents = Pick<ReturnType<typeof useSdk>["threads"]["events"], "list">;
type ChatEvent = Awaited<ReturnType<ChatEvents["list"]>>[number];

/** What the server puts in the place of a password or a code before it passes his words on. */
const HIDDEN = /\[REDACTED(?:_PRIVATE_KEY)?\]/;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function isHis(event: ChatEvent, words: string): boolean {
  if (event.type !== "client/turn/requested") return false;
  const his = oneLine(words);
  return event.data.input.some((part) => {
    if (part.type !== "text") return false;
    const kept = oneLine(part.text).split(HIDDEN);
    return kept.length === 1 ? kept[0] === his : kept.every((piece) => his.includes(piece));
  });
}

const turnOf = ({ scope }: ChatEvent) => (scope.kind === "turn" ? scope.turnId : null);

/** The place in the chat after which his next message comes. */
export async function endOfChat(events: ChatEvents, threadId: string): Promise<number> {
  const [last] = await events.list({ threadId, order: "desc", limit: "1" });
  return last?.seq ?? 0;
}

export type Found = {
  /** His message is in the chat. */
  arrived: boolean;
  reply: string | null;
  /** Nothing is added to the reply any more. */
  complete: boolean;
};

/**
 * What the manager answers to his message. A new chat begins with a report that the manager is ready, and a
 * manager at work goes on writing about that work: only words of the turn that took the message, and begun
 * after it, are an answer to it. `afterSeq` is 0 for a chat that began with this message.
 */
export async function findReply(
  events: ChatEvents,
  { threadId, afterSeq, words }: { threadId: string; afterSeq: number; words: string },
): Promise<Found> {
  const turns = await events.list({
    threadId,
    order: "asc",
    limit: "100",
    afterSeq: String(afterSeq),
    types: ["client/turn/requested", "turn/input/accepted", "turn/completed"],
  });
  const message = turns.find((e) => isHis(e, words));
  if (message?.type !== "client/turn/requested") return { arrived: false, reply: null, complete: false };
  const nothingYet: Found = { arrived: true, reply: null, complete: false };
  const { requestId, target } = message.data;
  const taken = turns.find((e) => e.type === "turn/input/accepted" && e.data.clientRequestId === requestId);
  const turn = taken ? turnOf(taken) : null;
  if (!taken || !turn) return nothingYet;

  const ended = turns.find((e) => e.type === "turn/completed" && turnOf(e) === turn);
  /** The message went into a turn that was under way. */
  const joined = "expectedTurnId" in target && target.expectedTurnId === turn;
  // In a new chat that is the turn of the report. Which words are for him shows only at its end.
  if (joined && afterSeq === 0 && !ended) return nothingYet;
  /** The first words count: what comes after them is about his other work again. */
  const onlyFirst = joined && afterSeq > 0;
  const said = await events.list({
    threadId,
    // Otherwise the last ones count: "I will look" comes first, and the answer after it.
    order: onlyFirst ? "asc" : "desc",
    limit: "20",
    afterSeq: String(taken.seq),
    ...(ended ? { beforeSeq: String(ended.seq) } : {}),
    types: ["item/completed"],
    experimental_itemKinds: ["agentMessage"],
  });
  const begun =
    onlyFirst && said.length > 0
      ? await events.list({
          threadId,
          order: "desc",
          limit: "20",
          beforeSeq: String(taken.seq),
          types: ["item/started"],
          experimental_itemKinds: ["agentMessage"],
        })
      : [];
  const begunBefore = new Set(begun.map((e) => (e.type === "item/started" ? e.data.item.id : "")));
  for (const e of said) {
    if (e.type !== "item/completed" || e.data.item.type !== "agentMessage" || turnOf(e) !== turn) continue;
    const { id, text, parentToolCallId } = e.data.item;
    // With a parent they are words of a helper to the manager.
    const reply = begunBefore.has(id) || parentToolCallId ? "" : markdownToPlainText(partForHim(text)).trim();
    if (reply) return { arrived: true, reply, complete: joined || ended !== undefined };
  }
  return nothingYet;
}
