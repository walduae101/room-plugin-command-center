// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { collectThreadMarkdownMessages } from "../server";

// Regression for task ocnmaf: collectThreadMarkdownMessages asked for 200/500/300 events.
// Cloudroom's threadEventsQuerySchema rejects limit > 100, so every attempt failed silently
// and chat file preview only ever saw the latest thread output.

const LIMIT_ERROR = "400 invalid_request: Thread event limit cannot exceed 100";

type EventsQuery = {
  threadId: string;
  limit?: string;
  order?: "asc" | "desc";
  beforeSeq?: string;
  types?: readonly string[];
  experimental_itemKinds?: readonly string[];
};
type SeqEvent = { seq: number; type: string; data: { item: { type: string; text?: string } } };

const agentMsg = (seq: number, text: string): SeqEvent => ({
  seq,
  type: "item/completed",
  data: { item: { type: "agentMessage", text } },
});
const reasoning = (seq: number): SeqEvent => ({
  seq,
  type: "item/completed",
  data: { item: { type: "reasoning" } },
});

/** Server-like events.list: limit cap, optional filter support, desc seq order, beforeSeq paging. */
function serverEventsList(events: SeqEvent[], opts: { itemKinds: boolean; types: boolean }) {
  return vi.fn(async (q: EventsQuery) => {
    if (Number(q.limit ?? 100) > 100) throw new Error(LIMIT_ERROR);
    if (q.experimental_itemKinds && !opts.itemKinds) throw new Error("400 invalid_request: Invalid event item kind");
    if (q.types && !opts.types) throw new Error("400 invalid_request: Invalid event type");
    const rows = events
      .filter(
        (r) =>
          (!q.types || q.types.includes(r.type)) &&
          (!q.experimental_itemKinds || q.experimental_itemKinds.includes(r.data.item.type)) &&
          (!q.beforeSeq || r.seq < Number(q.beforeSeq)),
      )
      .sort((a, b) => b.seq - a.seq);
    return rows.slice(0, Number(q.limit ?? 100));
  });
}

function makeRoom(list: ReturnType<typeof vi.fn>) {
  const warn = vi.fn();
  const room = {
    sdk: { threads: { events: { list } } },
    log: { warn, info: vi.fn(), error: vi.fn() },
  };
  return { room: room as unknown as Parameters<typeof collectThreadMarkdownMessages>[0], warn };
}

describe("collectThreadMarkdownMessages event limit", () => {
  it("never requests more than 100 events and pages through beforeSeq", async () => {
    const events = Array.from({ length: 250 }, (_, i) => agentMsg(i + 1, `message ${i + 1}`));
    const list = serverEventsList(events, { itemKinds: true, types: true });
    const { room, warn } = makeRoom(list);

    const messages = await collectThreadMarkdownMessages(room, "thr_test");

    expect(list).toHaveBeenCalledTimes(3);
    for (const [q] of list.mock.calls) expect(Number(q.limit)).toBeLessThanOrEqual(100);
    expect(list.mock.calls.map(([q]) => q.beforeSeq)).toEqual([undefined, "151", "51"]);
    expect(messages).toHaveLength(250);
    expect(messages[0]).toBe("message 250");
    expect(messages).toContain("message 1");
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the limit at 100 in the typesOnly and plain fallback modes", async () => {
    const events = [reasoning(3), agentMsg(2, "see [plan](/abs/plan.md)"), reasoning(1)];

    const typesOnly = serverEventsList(events, { itemKinds: false, types: true });
    const a = makeRoom(typesOnly);
    expect(await collectThreadMarkdownMessages(a.room, "thr_a")).toEqual(["see [plan](/abs/plan.md)"]);
    expect(typesOnly.mock.calls.map(([q]) => Number(q.limit))).toEqual([100, 100]);
    expect(typesOnly.mock.calls[1]![0].experimental_itemKinds).toBeUndefined();
    expect(a.warn).not.toHaveBeenCalled();

    const plain = serverEventsList(events, { itemKinds: false, types: false });
    const b = makeRoom(plain);
    expect(await collectThreadMarkdownMessages(b.room, "thr_b")).toEqual(["see [plan](/abs/plan.md)"]);
    expect(plain.mock.calls.map(([q]) => Number(q.limit))).toEqual([100, 100, 100]);
    expect(plain.mock.calls[2]![0].types).toBeUndefined();
    expect(b.warn).not.toHaveBeenCalled();
  });

  it("stops after 6 pages at most", async () => {
    const events = Array.from({ length: 1000 }, (_, i) => agentMsg(i + 1, `m${i + 1}`));
    const list = serverEventsList(events, { itemKinds: true, types: true });
    const { room } = makeRoom(list);

    const messages = await collectThreadMarkdownMessages(room, "thr_big");

    expect(list).toHaveBeenCalledTimes(6);
    expect(messages).toHaveLength(600);
  });

  it("logs exactly one content-free warning when every mode fails", async () => {
    const secretText = "PRIVATE chat body sk-abcdefghijklmnopqrstuvwxyz0123";
    const list = vi.fn(async () => {
      throw new Error("503 unavailable");
    });
    const { room, warn } = makeRoom(list);
    (room as unknown as { sdk: { threads: Record<string, unknown> } }).sdk.threads.output = vi.fn(
      async () => ({ output: secretText }),
    );

    const messages = await collectThreadMarkdownMessages(room, "thr_down");

    expect(messages).toEqual([secretText]);
    expect(list).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("thr_down");
    expect(line).toContain("page 1");
    expect(line).toContain("503 unavailable");
    expect(line).not.toContain("PRIVATE");
  });
});
