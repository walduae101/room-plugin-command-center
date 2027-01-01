import { describe, expect, it } from "vitest";
import { findReply } from "../src/app/manager-reply";
import { managerChats } from "./manager-chat";

const NOTHING = { arrived: true, reply: null, complete: false };
const HIS = "Is Nova finished?";

/** What the page finds after a message that was sent when the chat had `afterSeq` events. */
const found = (chat: ReturnType<typeof managerChats>, afterSeq: number, words = HIS) =>
  findReply(chat as never, { threadId: "thr_gm", afterSeq, words });

describe("the reply to his message in the chat of the manager", () => {
  it("is the last word of the turn that the message began, and nothing of the turns around it", async () => {
    const chat = managerChats();
    chat.says("Good morning.");
    chat.hears(HIS);
    expect(await found(chat, 4)).toEqual(NOTHING);
    chat.thinks("Nova, let me see.");
    chat.says("I look at Nova.");
    expect(await found(chat, 4)).toEqual({ arrived: true, reply: "I look at Nova.", complete: false });
    chat.says("**Yes**, Nova is finished.");
    chat.rests();
    chat.says("Atlas needs a picture.");
    expect(await found(chat, 4)).toEqual({ arrived: true, reply: "Yes, Nova is finished.", complete: true });
  });

  it("is what a manager at work begins to say after the message, and not what he says about his work", async () => {
    const chat = managerChats();
    chat.begins();
    chat.says("I look at Atlas first.");
    const finish = chat.starts("Atlas: 3 tests fail.");
    chat.hears(HIS);
    finish();
    expect(await found(chat, 4)).toEqual(NOTHING);
    chat.starts("Nova has 12 pages.", "thr_gm", { parentToolCallId: "call_1" })();
    chat.says("Yes, Nova is finished.");
    chat.says("Atlas: the tests pass now.");
    expect(await found(chat, 4)).toEqual({ arrived: true, reply: "Yes, Nova is finished.", complete: true });
  });

  it("is never the report of a new chat that the manager is ready", async () => {
    // The message comes after the report,
    const after = managerChats();
    after.hears("You are the manager. Report readiness.");
    after.says("Ready. I have looked at 16 projects.");
    after.rests();
    after.hears(HIS);
    expect(await found(after, 0)).toEqual(NOTHING);
    after.says("Yes, Nova is finished.");
    expect(await found(after, 0)).toMatchObject({ reply: "Yes, Nova is finished." });

    // or in the middle of it.
    const amid = managerChats();
    amid.hears("You are the manager. Report readiness.");
    amid.hears(HIS);
    amid.says("Ready. I have looked at 16 projects.");
    expect(await found(amid, 0)).toEqual(NOTHING);
    amid.says("Yes, Nova is finished.");
    amid.rests();
    expect(await found(amid, 0)).toEqual({ arrived: true, reply: "Yes, Nova is finished.", complete: true });
  });

  it("is only the part for him, and the whole answer where it has no part for the team", async () => {
    const reply = async (text: string) => {
      const chat = managerChats();
      chat.hears(HIS);
      chat.says(text);
      return (await found(chat, 0)).reply;
    };
    const his = "نعم، «نوفا» جاهزة. لا يلزمك شيء.";
    for (const line of ["للفريق:", "**للفريق:**", "**للفريق**:", "## للفريق", "- للفريق: أُغلقت A3.1.", "For the team:"])
      expect(await reply(`${his}\n\n${line}\n- نجح 48/48، والإصدار HOLD.`)).toBe(his);
    expect(await reply("التقرير وصل للفريق: اقرأه غدًا.")).toBe("التقرير وصل للفريق: اقرأه غدًا.");
    expect(await reply("للفريق:\nأُغلقت المهمة.")).toBe("للفريق: أُغلقت المهمة.");
  });

  it("is found for a message whose secret the server has hidden, and only for his own message", async () => {
    const chat = managerChats();
    chat.hears("The key is [REDACTED],\n use it for Nova");
    chat.says("Thank you.");
    expect(await found(chat, 0, "The key is sk-1234567890, use it for Nova")).toMatchObject({ arrived: true, reply: "Thank you." });
    expect(await found(chat, 0, "The key is sk-1234567890, use it for Atlas")).toEqual({ arrived: false, reply: null, complete: false });
    expect(await found(chat, 0)).toEqual({ arrived: false, reply: null, complete: false });
  });
});
