/** The chats of the manager as Cloudroom keeps and lists them, for the tests of the writing box. */

export type ListArgs = {
  threadId: string;
  afterSeq?: string;
  beforeSeq?: string;
  order?: "asc" | "desc";
  limit?: string;
  types?: readonly string[];
  experimental_itemKinds?: readonly string[];
};

type Row = {
  id: string;
  threadId: string;
  seq: number;
  createdAt: number;
  scope: { kind: "thread" } | { kind: "turn"; turnId: string };
  type: string;
  data: { item?: { id: string; type: string; text: string; parentToolCallId?: string } } & Record<string, unknown>;
};

export function managerChats() {
  const rows: Row[] = [];
  /** The turn that runs in a chat. */
  const running = new Map<string, string>();
  const add = (threadId: string, type: string, data: Row["data"] = {}, turnId?: string) =>
    void rows.push({
      id: `ev_${rows.length}`,
      threadId,
      seq: rows.filter((row) => row.threadId === threadId).length + 1,
      createdAt: 1,
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      type,
      data,
    });
  const begins = (threadId = "thr_gm") => {
    const turn = `turn_${rows.length}`;
    running.set(threadId, turn);
    add(threadId, "turn/started", {}, turn);
    return turn;
  };
  const rests = (threadId = "thr_gm") => {
    add(threadId, "turn/completed", { status: "completed" }, running.get(threadId));
    running.delete(threadId);
  };
  /** Begins a message and returns its end. Outside a turn it is a whole turn of its own. */
  const starts = (text: string, threadId = "thr_gm", item: { type?: string; parentToolCallId?: string } = {}) => {
    const alone = !running.has(threadId);
    const turn = running.get(threadId) ?? begins(threadId);
    const whole = { id: `item_${rows.length}`, type: "agentMessage", text, ...item };
    add(threadId, "item/started", { item: { ...whole, text: "" } }, turn);
    return () => {
      add(threadId, "item/completed", { item: whole }, turn);
      if (alone) rests(threadId);
    };
  };
  return {
    /** Cuts the line to the chats, not the one to the plugin. */
    lost: false,
    asked: [] as ListArgs[],
    /** The manager is at work from now on. */
    begins,
    /** He has said what he had to say. */
    rests,
    starts,
    says: (text: string, threadId?: string) => starts(text, threadId)(),
    thinks: (text: string, threadId?: string) => starts(text, threadId, { type: "reasoning" })(),
    /** A message reaches him: into the turn that runs, or as the beginning of a new one. */
    hears(text: string, threadId = "thr_gm") {
      const into = running.get(threadId) ?? null;
      const requestId = `req_${rows.length}`;
      add(threadId, "client/turn/requested", {
        requestId,
        input: [{ type: "text", text }],
        target: { kind: into ? "steer" : "auto", expectedTurnId: into },
      });
      add(threadId, "turn/input/accepted", { clientRequestId: requestId }, into ?? begins(threadId));
    },
    async list(args: ListArgs): Promise<Row[]> {
      this.asked.push(args);
      if (this.lost) throw new TypeError("Failed to fetch");
      if (Number(args.limit) > 100) throw new Error("Invalid limit");
      const found = rows.filter(
        (row) =>
          row.threadId === args.threadId &&
          row.seq > Number(args.afterSeq ?? 0) &&
          row.seq < Number(args.beforeSeq ?? Infinity) &&
          (!args.types || args.types.includes(row.type)) &&
          (!args.experimental_itemKinds || args.experimental_itemKinds.includes(row.data.item?.type ?? "")),
      );
      return (args.order === "desc" ? found.reverse() : found).slice(0, Number(args.limit ?? 100));
    },
  };
}
