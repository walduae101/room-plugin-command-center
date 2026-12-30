// @vitest-environment node
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearOwnerQuestionState,
  judgeOpenQuestions,
  judgeQuestion,
  questionProblems,
  questionToReplace,
  replaceQuestion,
  settleQuestion,
  takeObstacleBack,
} from "../src/server/owner-question";
import { clearRightsRequestState } from "../src/server/proof-of-rights";
import type { OwnerGateCategory } from "../src/shared/governance-policy";
import type { EscalationItem, InteractionUiSpec } from "../src/shared/model";
import type { OwnerAnswerIntent } from "../src/shared/owner-answer-intent";
import { formatOwnerGateRule, SIGNING_RULE } from "../src/shared/owner-gates";
import { FULL_AUTONOMOUS_MANDATE, PROJECT_GM_TOOLS_FINGERPRINT } from "../src/server/orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import { decisionWaitsForOwner, isAskedNow, REWRITE_TAKES_AT_MOST_MS } from "../src/shared/ui-model";
import { HIS_WITH_RIGHTS_IN_IT, RIGHTS_IN_EVERYDAY_WORDS } from "./rights-requests";

const CLEAR = {
  prompt: "Your server gets slower for about an hour while we measure how many players it can take. When may we?",
  choices: ["Tonight after midnight", "Not yet, I will say when"],
  recommendation: "Wait until the new games are finished. Then one measurement is enough.",
};

type Reading = { decision: OwnerGateCategory; onlyRights?: boolean; clear: boolean; why?: string; unclear?: string; needsMore?: unknown; stopsWork?: unknown };

/**
 * `reading` is what the AI in the owner's place answers; it can be another one for each question. Another reader
 * looks beside it for rights alone: `rightsAsked`.
 */
function setup(reading?: Reading | Error | ((prompt: string) => Reading | Error)) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  const asked: string[] = [];
  const rightsAsked: string[] = [];
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    ...(reading
      ? {
          experimental_aiServices: {
            complete: async ({ prompt }: { prompt: string }) => {
              const isForRights = prompt.includes("never to be asked who may use");
              (isForRights ? rightsAsked : asked).push(prompt);
              const answer = typeof reading === "function" ? reading(prompt) : reading;
              if (answer instanceof Error) throw answer;
              if (isForRights) return { hisPart: "", onlyRights: answer.onlyRights === true };
              return { why: "", unclear: "", ...answer };
            },
          },
        }
      : {}),
  } as unknown as RoomPluginApi;
  const ask = (extra: Partial<Parameters<ExecutiveCenterDb["askDecision"]>[0]> = {}) =>
    db.askDecision({ projectId: "p1", prompt: CLEAR.prompt, choices: CLEAR.choices, category: "approval", blocking: true, ...extra });
  /** A task that rests until `questionId` is answered. */
  const resting = (questionId: string) => {
    const task = db.createTask({ projectId: "p1", title: "Measure the server" });
    const wait = { code: "held" as const, ar: "بانتظار إجابتك", en: "Waiting for your answer", taskIds: [], retryAt: null, asked: true, questionId };
    db.setTaskStartWait(task.id, wait);
    db.updateTaskStartState(task.id, { retry: wait });
    return task.id;
  };
  const judge = (named: OwnerGateCategory = "none", question: Partial<typeof CLEAR & { before: string; choiceIntents: OwnerAnswerIntent[] }> = {}) =>
    judgeQuestion(room, db, { ...CLEAR, ...question, projectId: "p1", named });
  return { db, room, asked, rightsAsked, ask, resting, judge };
}

beforeEach(() => {
  clearOwnerQuestionState();
  clearRightsRequestState();
});

describe("what a question to the owner may look like", () => {
  it("a short question in everyday words passes", () => {
    expect(questionProblems(CLEAR)).toEqual([]);
    expect(
      questionProblems({
        prompt: "هل ننشر اللعبة للجميع على https://meridian.example/play مقابل 20 دولارًا شهريًا؟",
        choices: ["نعم، انشروها", "لا، ليس الآن"],
      }),
    ).toEqual([]);
  });

  it.each([
    ["هل نعتمد T11.0B الآن؟", "task number"],
    ["Is esc_my4vanai_p4j4f7 settled?", "internal id"],
    ["هل نقبل نتيجة 1232/1926؟", "count from a test"],
    ["May we ship build 9f3ac21b7d?", "checksum"],
    ["هل نحذف report.json؟", "file name"],
    ["هل نحذف C:/projects/Shop/old؟", "path"],
    ["هل ندخل الصورة في APK؟", "word for specialists"],
    [`Shall we go on ${"and on ".repeat(40)}?`, "characters, 200 are the most"],
  ])("sends back: %s", (prompt, problem) => {
    expect(questionProblems({ ...CLEAR, prompt }).join()).toContain(problem);
  });

  it.each([
    "هل نطلق اللعبة يوم 2027/01/15؟",
    "May we commit to a one-year contract with the host for $240?",
    "Buy the domain sable.sh for $40?",
    "Shall we publish V2.0 now?",
    "هل ندفع 1,250 درهمًا في 15/01/2027 لخطة Google Workspace؟",
    "Do you want the app for iOS 18.2 and Android 15 or for iPhones only?",
  ])("lets through: %s", (prompt) => {
    expect(questionProblems({ ...CLEAR, prompt })).toEqual([]);
  });

  it("choices and advice count as well, and a refusal never repeats a secret", () => {
    expect(questionProblems({ ...CLEAR, choices: ["a", "b", "c", "d", "e"] }).join()).toContain("5 choices");
    expect(questionProblems({ ...CLEAR, recommendation: "x".repeat(241) }).join()).toContain("recommendation");
    const secret = `sk-proj-${"Ab3".repeat(16)}`;
    const said = questionProblems({ ...CLEAR, choices: [`${secret} ${"x".repeat(90)}`] }).join();
    expect(said).toContain("the choice");
    expect(said).not.toContain(secret.slice(0, 20));
  });
});

describe("whose decision a question is", () => {
  const MONEY = { decision: "financial_spend", clear: true } as const;
  const TEAMS = { decision: "none", clear: true, why: "A preview nobody else sees." } as const;

  it("a clear question of his passes, and is read once", async () => {
    const { judge, asked } = setup(MONEY);
    expect(await judge("financial_spend")).toEqual({ gate: "financial_spend", refusal: null });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(CLEAR.prompt);
  });

  it("a decision of his that nobody has named is found", async () => {
    expect(await setup(MONEY).judge()).toEqual({ gate: "financial_spend", refusal: null });
  });

  it("what is none of his decisions is the team's, whatever words it uses, and nobody is sent back for it", async () => {
    const { judge } = setup(TEAMS);
    expect(await judge("none", { prompt: "Shall we publish the preview for the team now?" })).toEqual({ gate: "none", refusal: null });
  });

  it("a manager that calls it his is asked to think again, with the reason", async () => {
    const { gate, refusal } = await setup(TEAMS).judge("live_public_release");
    expect(gate).toBe("none");
    expect(refusal).toContain("PROBABLY_NOT_THE_OWNERS");
    expect(refusal).toContain("A preview nobody else sees.");
    expect(refusal).toContain("recommendedChoices");
  });

  it("an unclear question goes back with what stops him", async () => {
    const { judge } = setup({ ...MONEY, clear: false, unclear: "What is a cold start?" });
    expect((await judge()).refusal).toContain("What is a cold start?");
  });

  it("nobody can keep a question from him: the third try passes, but never with the words he cannot know", async () => {
    const { judge, asked } = setup(TEAMS);
    const tries = [await judge("legal_or_policy"), await judge("legal_or_policy"), await judge("legal_or_policy")];
    expect(tries.map(({ refusal }) => Boolean(refusal))).toEqual([true, true, false]);
    expect(tries[2]!.gate).toBe("legal_or_policy");
    expect(asked).toHaveLength(2);
    expect((await judge("legal_or_policy", { prompt: "هل نعتمد T11.0B الآن؟" })).refusal).toContain("task number");
    expect(asked).toHaveLength(2);
  });

  it("a routine question in between does not start the count again", async () => {
    const { judge } = setup(TEAMS);
    await judge("legal_or_policy");
    await judge();
    await judge("legal_or_policy");
    await judge();
    expect((await judge("legal_or_policy")).refusal).toBeNull();
  });

  it("the reader also says what an answer needs from him and what stops the work", async () => {
    const { judge, asked } = setup({ ...MONEY, needsMore: [], stopsWork: [2] });
    expect(await judge("financial_spend", { choiceIntents: ["hold", "continue"] })).toEqual({
      gate: "financial_spend",
      refusal: null,
      needsWords: [],
      choiceIntents: ["continue", "hold"],
    });
    expect(asked[0]).toContain(`1. ${CLEAR.choices[0]}\n2. ${CLEAR.choices[1]}`);
  });

  it.each([
    ["names every choice", { needsMore: [1, 2], stopsWork: [2, 1] }],
    ["answers with something else", { needsMore: "none", stopsWork: null }],
    ["is not there", undefined],
  ])("a reader that %s changes no mark that fits the words", async (_name, lists) => {
    const { judge } = setup(lists && { ...MONEY, ...lists });
    expect(await judge("financial_spend", { choiceIntents: ["continue", "hold"] })).toEqual({
      gate: "financial_spend",
      refusal: null,
      choiceIntents: ["continue", "hold"],
    });
    expect((await judge("financial_spend")).choiceIntents).toBeUndefined();
  });

  it("a plain no to one of his decisions stops its work, unless the manager can go on without it", async () => {
    const { judge } = setup({ ...MONEY, needsMore: [], stopsWork: [] });
    const question = { prompt: "Buy the licence for 49 USD?", choices: ["Yes", "No"] };
    expect((await judge("financial_spend", question)).choiceIntents).toEqual(["continue", "hold"]);
    expect((await judge("financial_spend", { ...question, choiceIntents: ["continue", "continue"] })).choiceIntents).toEqual(["continue", "continue"]);
  });

  it("without an AI the manager and the words tell, also those of the question before", async () => {
    for (const reading of [undefined, new Error("quota")]) {
      const { judge } = setup(reading);
      expect(await judge()).toEqual({ gate: "none", refusal: null });
      expect((await judge("legal_or_policy")).gate).toBe("legal_or_policy");
      expect((await judge("none", { prompt: "Shall we publish the game on Google Play now?" })).gate).toBe("live_public_release");
      expect((await judge("none", { before: "Buy the $20 monthly plan for hosting?" })).gate).toBe("financial_spend");
    }
  });

  describe("a question for proof that the project's own pictures and voices may be used", () => {
    // Two questions of 28 and 29 December 2026, word for word. He had made all of it with AI, and the file itself said so.
    const PICTURE = {
      prompt:
        "هل عندك ما يثبت حق استخدام صورة بو سالم واقفًا بالدلة في ردهة الكمبيوتر وتوزيعها داخل لعبة الجوال؟ نحتاجه لإظهار نفس الشخصية، ولن ننشر اللعبة بهذا القرار.",
      choices: ["عندي إثبات وسأرفقه", "سأقدّم صورة لبو سالم مع إثبات حق استخدامها", "أجّلوا إدراج الصورة"],
      recommendation:
        "نفضّل الصورة الأصلية للحفاظ على الردهة التي اخترتها. يكفي مستند يوضح مصدر الصورة وحق تضمينها في اللعبة وشروط ذكر صاحبها، مع إخفاء البيانات الخاصة.",
    };
    const VOICES = {
      prompt:
        "هل عندك إثبات يسمح بتوزيع أصوات مقدّمي «مريديان» مع لعبة الكمبيوتر؟ دون إثبات يبقى طرح اللعبة للجمهور معلّقًا ونواصل تجربتها داخليًا بالأصوات نفسها.",
      choices: ["سأرفق الإثبات لمراجعته والإبقاء على الأصوات", "أجّلوا الطرح العام واستمروا بالتجربة الخاصة بالأصوات نفسها"],
      recommendation:
        "أرفق ما يبيّن حق تضمين الأصوات في اللعبة وأي شروط لذكر المصدر، مع إخفاء بيانات الحساب والدفع. لن نحذف الأصوات أو نبدّلها. سنراجع الإثبات قبل أي قرار نشر منفصل.",
    };
    const LEGAL = { decision: "legal_or_policy", onlyRights: false, clear: true } as const;

    it.each(["none", "legal_or_policy", "live_public_release"] as const)("never reaches him, however often and whenever it comes (named %s)", async (named) => {
      const { judge } = setup({ decision: named === "live_public_release" ? "none" : "legal_or_policy", onlyRights: true, clear: true });
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        for (const card of [PICTURE, VOICES, PICTURE, PICTURE, PICTURE]) {
          const { gate, refusal } = await judge(named, card);
          expect(gate).toBe("none");
          expect(refusal).toContain("RIGHTS_ARE_YOURS");
          vi.advanceTimersByTime(20 * 60_000);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(RIGHTS_IN_EVERYDAY_WORDS)("is noticed in everyday words too: '%s'", async (prompt) => {
      const { judge, rightsAsked } = setup({ ...LEGAL, onlyRights: true });
      expect((await judge("legal_or_policy", { prompt, choices: ["Yes", "No"], recommendation: "" })).refusal).toContain("RIGHTS_ARE_YOURS");
      expect(rightsAsked.join()).toContain(prompt);
    });

    it.each([PICTURE.prompt, ...HIS_WITH_RIGHTS_IN_IT])("without an AI nothing is held back: '%s'", async (prompt) => {
      for (const reading of [undefined, new Error("quota")]) {
        for (const asks of ["question", "obstacle"] as const) {
          const { db, room } = setup(reading);
          const question = { ...CLEAR, prompt, recommendation: "", projectId: "p1", named: "legal_or_policy", asks } as const;
          expect(await judgeQuestion(room, db, question)).toMatchObject({ gate: "legal_or_policy", refusal: null });
        }
      }
    });

    it("whoever looks at rights alone sees the advice, the details and what only the layout says, also the second one", async () => {
      const { db, room, rightsAsked } = setup({ ...LEGAL, onlyRights: true });
      const more = { details: "It was in the first folder.", uiSpec: { title: "A picture from 2024" } };
      expect((await judgeQuestion(room, db, { ...PICTURE, ...more, projectId: "p1", named: "legal_or_policy" })).refusal).toContain("RIGHTS_ARE_YOURS");
      expect(rightsAsked).toHaveLength(2);
      for (const text of [PICTURE.recommendation.slice(0, 40), more.details, more.uiSpec.title]) {
        for (const prompt of rightsAsked) expect(prompt).toContain(text);
      }
    });

    it("the words never overrule an AI that has read it: a contract or real people's data stays his", async () => {
      for (const prompt of [
        "The composer offers us a contract with the rights to use his song. Do we have to prove anything before you accept it?",
        "هل لديك إثبات حق استخدام صور اللاعبين الحقيقيين في قائمة المتصدرين؟",
      ]) {
        expect(await setup(LEGAL).judge("legal_or_policy", { ...PICTURE, prompt })).toMatchObject({ gate: "legal_or_policy", refusal: null });
      }
      expect(await setup(LEGAL).judge("legal_or_policy", PICTURE)).toMatchObject({ gate: "legal_or_policy", refusal: null });
    });

    it("its manager reads what holds instead, and what it is no permission for", async () => {
      const { refusal } = await setup({ ...LEGAL, onlyRights: true }).judge("legal_or_policy", PICTURE);
      expect(refusal).toContain("the origin data inside the file");
      expect(refusal).toContain("A missing proof stops, deletes and puts off nothing");
      expect(refusal).toContain("no permission to publish, upload, buy, sign, accept terms, answer a complaint from outside");
      expect(refusal).not.toContain("recommendedChoices");
    });

    it("in words nobody has thought of, the reader notices it, under every name and also at the third try", async () => {
      const other = { prompt: "Whose work is the falcon on the first page?", choices: ["Mine", "I do not know"], recommendation: "" };
      for (const named of ["none", "legal_or_policy", "physical_hardware_or_keys"] as const) {
        const { judge } = setup({ decision: "legal_or_policy", onlyRights: true, clear: true });
        for (let i = 0; i < 5; i += 1) expect((await judge(named, other)).refusal).toContain("RIGHTS_ARE_YOURS");
      }
      const mixed = setup((prompt) => (prompt.includes("falcon") ? { decision: "none", onlyRights: true, clear: true } : { ...LEGAL, clear: false, unclear: "all" }));
      for (let i = 0; i < 2; i += 1) expect((await mixed.judge("legal_or_policy")).refusal).toContain("OWNER_WOULD_NOT_UNDERSTAND");
      expect((await mixed.judge("legal_or_policy", other)).refusal).toContain("RIGHTS_ARE_YOURS");
    });

    // One of 20 real questions that a small model took for a matter of rights. For 5 hours nobody could ask it.
    const PAPER = { prompt: "تحتاج أبل إثبات ملكية الاسم التجاري قبل 5 يناير. هل ترفعه؟", choices: ["سأرفعه", "ليس الآن"], recommendation: "" };
    /** The first who looks for rights finds nothing else in it; `second` is what the next one says. */
    function twoReaders(second: boolean | Error, decision: OwnerGateCategory | Error = "legal_or_policy") {
      let isFirst = true;
      return setup((prompt) => {
        if (!prompt.includes("never to be asked who may use")) return decision instanceof Error ? decision : { decision, clear: true };
        const says = isFirst || second;
        isFirst = false;
        return says instanceof Error ? says : { ...LEGAL, onlyRights: says };
      });
    }

    it.each([
      ["another AI sees his decision in it", false],
      ["no other AI answers", new Error("timed out")],
    ] as const)("one AI alone keeps none of his decisions from him: %s", async (_why, second) => {
      for (const named of ["none", "legal_or_policy", "physical_hardware_or_keys"] as const) {
        clearRightsRequestState();
        const { judge, rightsAsked } = twoReaders(second);
        expect(await judge(named, PAPER)).toMatchObject({ refusal: null });
        expect(rightsAsked.length).toBeGreaterThan(1);
        // No other opinion each time it is asked again.
        const { length } = rightsAsked;
        for (let i = 0; i < 2; i += 1) expect(await judge(named, PAPER)).toMatchObject({ refusal: null });
        expect(rightsAsked).toHaveLength(length);
      }
      // The reader in his place does not answer either: the name that its manager gave it counts.
      clearRightsRequestState();
      expect(await twoReaders(second, new Error("timed out")).judge("legal_or_policy", PAPER)).toMatchObject({ gate: "legal_or_policy", refusal: null });
    });

    it("both of them, or the reader in his place, keep it from him", async () => {
      expect((await twoReaders(true).judge("legal_or_policy", PICTURE)).refusal).toContain("RIGHTS_ARE_YOURS");
      clearRightsRequestState();
      const { judge, rightsAsked } = twoReaders(false, "none");
      expect((await judge("legal_or_policy", PICTURE)).refusal).toContain("RIGHTS_ARE_YOURS");
      expect(rightsAsked).toHaveLength(1);
    });

    it("where the reader in his place does not answer, two have to agree as well, also when nobody has named it as his", async () => {
      const silent = new Error("timed out");
      expect((await twoReaders(true, silent).judge("none", PICTURE)).refusal).toContain("RIGHTS_ARE_YOURS");
      clearRightsRequestState();
      expect((await twoReaders(false, silent).judge("none", PAPER)).refusal).toBeNull();
    });

    it("a card that has just stayed with him is not taken away by the next check, whatever another reading says", async () => {
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        let decision: OwnerGateCategory = "legal_or_policy";
        let isFirst = true;
        const { db, room, ask, judge } = setup((prompt) => {
          if (!prompt.includes("never to be asked who may use")) return { decision, clear: true };
          const onlyRights = isFirst;
          isFirst = false;
          return { ...LEGAL, onlyRights };
        });
        db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous" });
        expect((await judge("legal_or_policy", PAPER)).refusal).toBeNull();
        const card = ask({ prompt: PAPER.prompt, choices: PAPER.choices, ownerGate: "legal_or_policy" });
        [decision, isFirst] = ["none", true];
        for (let i = 0; i < 3; i += 1) {
          vi.advanceTimersByTime(60_000);
          await judgeOpenQuestions(room, db);
        }
        expect(db.getDecision(card.id)?.status).toBe("open");
      } finally {
        vi.useRealTimers();
      }
    });

    it("a second one that is too slow does not keep the next request from being read", async () => {
      const { judge, rightsAsked } = twoReaders(new Error("timed out"));
      await judge("legal_or_policy", PAPER);
      await judge("legal_or_policy", { ...PAPER, prompt: PICTURE.prompt });
      expect(rightsAsked.at(-1)).toContain(PICTURE.prompt);
    });

    it("an agent has its answer within its 75 seconds, however slow the AIs are", async () => {
      vi.useFakeTimers({ now: Date.now() });
      try {
        const slow = () => {
          const it = twoReaders(true);
          const services = it.room.experimental_aiServices as unknown as { complete: (input: { prompt: string }) => Promise<unknown> };
          const { complete } = services;
          const startedAt = Date.now();
          services.complete = async (input) => {
            const isSecond = Date.now() - startedAt >= 39_000;
            const answer = await complete(input);
            await new Promise((resolve) => setTimeout(resolve, isSecond ? 24_000 : 39_000));
            return answer;
          };
          return it;
        };
        const takes = async (call: Promise<unknown>) => {
          const startedAt = Date.now();
          let took = 0;
          void call.then(() => (took = Date.now() - startedAt));
          await vi.advanceTimersByTimeAsync(200_000);
          return { took: took / 1_000, said: await call };
        };
        const asked = slow();
        expect(await takes(asked.judge("legal_or_policy", PICTURE))).toMatchObject({ took: 63, said: { refusal: expect.stringContaining("RIGHTS_ARE_YOURS") } });
        clearRightsRequestState();
        const { db, room, ask } = slow();
        const card = ask({ prompt: PICTURE.prompt, choices: PICTURE.choices, ownerGate: "legal_or_policy" });
        expect(await takes(settleQuestion(room, db, card, "The team keeps the picture."))).toEqual({ took: 63, said: null });
        clearRightsRequestState();
        const other = slow();
        const task = other.db.createTask({ projectId: "p1", title: "Build the lobby" });
        const esc = other.db.createEscalation({ projectId: "p1", taskId: task.id, workerThreadId: null, level: "human", obstacleSummary: PICTURE.prompt, rawDetails: "", choices: PICTURE.choices });
        other.db.updateEscalation(esc.id, { ownerGate: "legal_or_policy", plainSummary: PICTURE.prompt });
        expect(await takes(takeObstacleBack(other.room, other.db, other.db.getEscalation(esc.id)!))).toEqual({ took: 63, said: null });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a reader who sees money or a release in it leaves it with him", async () => {
      for (const decision of ["financial_spend", "live_public_release"] as const) {
        expect(await setup({ decision, onlyRights: true, clear: true }).judge(decision)).toMatchObject({ gate: decision, refusal: null });
      }
    });

    it("a complaint that somebody has really sent still reaches him", async () => {
      const prompt = "وصلت شكوى من رسام يقول إن صورة البداية له. هل نرد عليه بأننا صنعناها؟";
      expect(await setup(LEGAL).judge("legal_or_policy", { ...PICTURE, prompt })).toMatchObject({ gate: "legal_or_policy", refusal: null });
    });

    it("an open card about it its manager takes back", async () => {
      const { db, room, ask } = setup({ decision: "legal_or_policy", onlyRights: true, clear: true });
      const card = ask({ prompt: PICTURE.prompt, choices: PICTURE.choices, ownerGate: "legal_or_policy" });
      expect(await settleQuestion(room, db, card, "The team keeps the picture.")).toBeNull();
      expect(db.listOpenDecisions()).toEqual([]);
    });

    it("as an obstacle its manager settles it", async () => {
      const { db, room } = setup({ ...LEGAL, onlyRights: true });
      const { refusal } = await judgeQuestion(room, db, { ...PICTURE, projectId: "p1", named: "legal_or_policy", asks: "obstacle" });
      expect(refusal).toContain("RIGHTS_ARE_YOURS");
      expect(refusal).toContain("hq_resolve_escalation");
    });

    it.each<[OwnerGateCategory, string]>([
      ["financial_spend", "لا يوجد ما يثبت حق استخدام موسيقى البداية. هل نشتري ترخيصها بمبلغ 40 دولارًا؟"],
      ["financial_spend", "We have no proof that we may use the music. Shall we buy its licence for 40 USD?"],
      ["live_public_release", "Do we publish the game now? Nobody has proof of the rights to the pictures."],
    ])("never holds back a payment or a release that also speaks of rights (%s: %s)", async (decision, prompt) => {
      for (const named of ["none", decision] as const) {
        expect(await setup({ decision, clear: true }).judge(named, { ...PICTURE, prompt })).toMatchObject({ gate: decision, refusal: null });
      }
    });
  });

  describe("a question whether the app may be signed", () => {
    // The question of 29 December 2026. "This is so tech request for average users", he wrote, and that apps are
    // to be signed for all devices without him.
    const SIGN = {
      prompt: "حتى يقبل هاتفك تحديث أطلس، نحتاج إلى توقيع التطبيق المحفوظ على كمبيوترك. هل تسمح باستخدامه مرة واحدة لتجهيز نسخة خاصة بهاتفك؟ لن نرفعها أو ننشرها.",
      choices: ["استخدموا التوقيع لتجهيز نسخة واحدة لهاتفي فقط", "أجّلوا التوقيع وأبقوا النسخة الحالية"],
      recommendation: "أوصي بتجهيز النسخة لتتمكن من تجربة الإصلاحات على هاتفك. يبقى التوقيع على كمبيوترك، ولا تحتاج إلى إرسال كلمة مرور أو أي ملف.",
    };
    const KEYS = { decision: "physical_hardware_or_keys", clear: true } as const;

    it.each([
      ["physical_hardware_or_keys", SIGN],
      ["none", SIGN],
      ["physical_hardware_or_keys", { prompt: "May we sign the app with the key on your computer? We will not copy or upload the key.", choices: ["Yes", "No"], recommendation: "" }],
      ["physical_hardware_or_keys", { prompt: "Shall we use the signing key for the version for the store?", choices: ["Yes, sign it", "Not yet"], recommendation: "" }],
      ["physical_hardware_or_keys", { prompt: "هل نوقّع نسخة الآيفون ونسخة ويندوز أيضًا؟", choices: ["نعم", "لا"], recommendation: "" }],
      ["physical_hardware_or_keys", { prompt: "هل تسمح بإنشاء مفتاح توقيع للتطبيق؟", choices: ["نعم", "لا"], recommendation: "" }],
    ] as const)("goes back to its manager, who has it signed (named %s: %j)", async (named, question) => {
      const { judge, asked } = setup(KEYS);
      const { gate, refusal } = await judge(named, { ...question, choices: [...question.choices] });
      expect(gate).toBe(named);
      expect(refusal).toContain("SIGN_IT_YOURSELF");
      expect(refusal).toContain("for every device and as the file for the store");
      expect(refusal).toContain("Uploading and publishing stay his decision");
      expect(asked).toEqual([]);
    });

    it("holds it back three times: the next one reaches him, however long it takes, and then it starts again", async () => {
      const { judge } = setup(KEYS);
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        const refused: boolean[] = [];
        for (let i = 0; i < 6; i += 1) {
          refused.push(Boolean((await judge("physical_hardware_or_keys", SIGN)).refusal));
          vi.advanceTimersByTime(7 * 24 * 60 * 60_000);
          clearOwnerQuestionState();
        }
        expect(refused).toEqual([true, true, true, false, true, true]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each<[OwnerGateCategory, string]>([
      ["physical_hardware_or_keys", "بحثنا عن مفتاح التوقيع ولم نجده على كمبيوترك. هل لديك نسخة منه؟"],
      ["physical_hardware_or_keys", "The signing key of the app is lost. Do you have a copy of it?"],
      ["physical_hardware_or_keys", "لا نعرف كلمة مرور توقيع التطبيق وبحثنا عنها. هل تتذكرها؟"],
      ["physical_hardware_or_keys", "Shall we replace the signing key of the app? Phones would refuse the next update."],
      ["physical_hardware_or_keys", "هل ننشئ مفتاح توقيع جديدًا للتطبيق بدل القديم؟"],
      ["physical_hardware_or_keys", "To sign the iPhone app we need your Apple account. Will you sign in?"],
      ["physical_hardware_or_keys", "Shall we send the signing key of the app to the agency?"],
      ["live_public_release", "هل نوقّع التطبيق وننشره على Google Play الآن؟"],
      ["live_public_release", "Shall we sign the app and publish it on Google Play?"],
      ["financial_spend", "Shall we buy a certificate for 200 USD to sign the Windows app?"],
      ["legal_or_policy", "هل توقّع العقد مع الاستوديو قبل توقيع التطبيق؟"],
    ])("never holds back what is really his (%s: %s)", async (decision, prompt) => {
      for (const named of ["none", decision] as const) {
        expect(await setup({ decision, clear: true }).judge(named, { prompt, choices: ["نعم", "لا"], recommendation: "" })).toMatchObject({ gate: decision, refusal: null });
      }
    });

    it.each(["Where does the button to sign in go in the app?", "وقع خطأ في التطبيق. هل نعيد التجربة على جهازك؟", "هل موقع التطبيق واضح لك؟"])(
      "is not mixed up with other words: %s",
      async (prompt) => {
        expect((await setup(KEYS).judge("physical_hardware_or_keys", { prompt, choices: ["نعم", "لا"], recommendation: "" })).refusal).toBeNull();
      },
    );

    it("leaves an obstacle alone, and a card that is written again", async () => {
      const { db, room } = setup(KEYS);
      const asked = { ...SIGN, projectId: "p1", named: "physical_hardware_or_keys" as const };
      expect((await judgeQuestion(room, db, { ...asked, asks: "obstacle" })).refusal).toBeNull();
      expect((await judgeQuestion(room, db, { ...asked, rewrites: true })).refusal).toBeNull();
    });

    it("is answered beforehand for every manager and every agent", () => {
      // Not in WHO_DECIDES_RULE: the standing instructions of the managers are cut at 3500 characters.
      expect(FULL_AUTONOMOUS_MANDATE).toContain(SIGNING_RULE);
      expect(formatOwnerGateRule()).toContain("Sign apps yourself.");
      expect(formatOwnerGateRule()).not.toContain("signing keys and 2FA");
    });
  });
});

describe("open questions from before he said what he wants to be asked", () => {
  const TEAMS = { decision: "none", clear: true } as const;
  const told = (room: RoomPluginApi) =>
    (room.sdk.threads.send as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([m]) => (m as { input: Array<{ text: string }> }).input[0]!.text);
  function withManager(reading: Parameters<typeof setup>[0]) {
    const it = setup(reading);
    it.db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous", gmThreadId: "thr_gm" });
    it.db.setProjectGmToolsFingerprint("p1", "custom", PROJECT_GM_TOOLS_FINGERPRINT);
    Object.assign(it.room, {
      sdk: {
        threads: {
          send: vi.fn(async () => ({ ok: true })),
          get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
          list: async () => [],
        },
      },
    });
    return it;
  }

  it.each(["full_autonomous", "supervised"] as const)("one about rights is taken away and answered by nobody, also when it was stored as his (%s)", async (autonomyMode) => {
    const { db, room, ask, resting } = withManager({ decision: "legal_or_policy", onlyRights: true, clear: true });
    db.updateProjectProfile({ projectId: "p1", autonomyMode });
    const card = ask({
      prompt: "Do you have proof that we may use the picture in the lobby?",
      choices: ["I have proof", "Use another picture"],
      recommendedChoices: ["I have proof"],
      ownerGate: "legal_or_policy",
    });
    const taskId = resting(card.id);
    await judgeOpenQuestions(room, db);
    expect(db.listOpenDecisions()).toEqual([]);
    expect(db.getDecision(card.id)).toBeNull();
    expect(told(room).filter((text) => text.includes("RIGHTS_ARE_YOURS"))).toHaveLength(1);
    expect(told(room).join()).not.toContain("I have proof");
    expect(db.getTask(taskId)?.startWait?.questionId ?? null).toBeNull();
  });

  describe("one about rights stays with him", () => {
    const LOBBY = { prompt: "May we keep the voice of the singer in the lobby?", choices: ["Keep it", "Use another"], ownerGate: "legal_or_policy" } as const;
    const ONLY_RIGHTS = { decision: "legal_or_policy", onlyRights: true, clear: true } as const;

    it("unlike the same card with nothing of his in it", async () => {
      const { db, room, ask, rightsAsked } = withManager(ONLY_RIGHTS);
      const card = ask({ ...LOBBY, choices: [...LOBBY.choices] });
      await judgeOpenQuestions(room, db);
      expect(rightsAsked).toHaveLength(2);
      expect(db.getDecision(card.id)).toBeNull();
    });

    it.each(["financial_spend", "live_public_release", "final_launch_signoff"] as const)(
      "under %s, unless the reader in his place finds nothing of his in it either",
      async (ownerGate) => {
        vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
        try {
          for (const [reading, stays] of [[ownerGate, true], ["none", false], [new Error("no AI"), true]] as const) {
            clearRightsRequestState();
            clearOwnerQuestionState();
            const { db, room, ask, asked } = withManager((prompt) =>
              prompt.includes("never to be asked who may use") ? ONLY_RIGHTS : reading instanceof Error ? reading : { decision: reading, clear: true },
            );
            const card = ask({ ...LOBBY, choices: [...LOBBY.choices], ownerGate });
            await judgeOpenQuestions(room, db);
            expect(db.getDecision(card.id)?.status).toBe(stays ? "open" : undefined);
            // The check of each minute does not ask about it again and again.
            const before = asked.filter((prompt) => prompt.includes(LOBBY.prompt)).length;
            for (let i = 0; i < 5; i += 1) {
              vi.advanceTimersByTime(60_000);
              await judgeOpenQuestions(room, db);
            }
            expect(asked.filter((prompt) => prompt.includes(LOBBY.prompt)).length - before).toBeLessThanOrEqual(1);
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("under money, when one reader of rights is wrong once and the price stands only in the details", async () => {
      clearRightsRequestState();
      clearOwnerQuestionState();
      let isFirst = true;
      const { db, room, ask, rightsAsked } = withManager((prompt) => {
        // The reader in his place judges by what he is shown, and there the price is missing.
        if (!prompt.includes("never to be asked who may use")) return { decision: prompt.includes("49 dollars") ? "financial_spend" : "none", clear: true };
        const onlyRights = isFirst;
        isFirst = false;
        return { ...ONLY_RIGHTS, onlyRights };
      });
      const card = ask({ ...LOBBY, choices: [...LOBBY.choices], details: "The shop sells it for 49 dollars.", ownerGate: "financial_spend" });
      await judgeOpenQuestions(room, db);
      expect(rightsAsked.length).toBeGreaterThan(1);
      expect(db.getDecision(card.id)?.status).toBe("open");
    });

    it("where its details carry a letter from outside, and its manager can write it again", async () => {
      const details = "Her lawyer wrote on 3 December and wants an answer by 5 January.";
      const { db, room, ask, rightsAsked } = withManager((prompt) => ({ ...ONLY_RIGHTS, onlyRights: !prompt.includes("Her lawyer wrote") }));
      const card = ask({ ...LOBBY, choices: [...LOBBY.choices], details });
      await judgeOpenQuestions(room, db);
      expect(rightsAsked[0]).toContain(details);
      expect(db.getDecision(card.id)?.status).toBe("open");
      const again = { ...LOBBY, recommendation: "", details, projectId: "p1", named: LOBBY.ownerGate };
      expect((await judgeQuestion(room, db, again)).refusal).toBeNull();
    });

    it.each(["held", "failed"])("while his answer is on its way, and when it did not arrive (%s)", async (state) => {
      const { db, room, ask } = withManager(ONLY_RIGHTS);
      const card = ask({ ...LOBBY, choices: [...LOBBY.choices] });
      const held = { key: `decision_${card.id}`, kind: "answer", state, projectId: "p1", label: "", error: null, createdAt: 0 };
      vi.spyOn(db, "listHeldActions").mockReturnValue([held] as never);
      await judgeOpenQuestions(room, db);
      expect(db.getDecision(card.id)?.status).toBe("open");
    });

    it("until an AI can read it", async () => {
      let isThere = false;
      const { db, room, ask } = withManager(() => (isThere ? ONLY_RIGHTS : new Error("no AI")));
      const card = ask({ prompt: "Do you have proof that we may use the picture in the lobby?", choices: ["I have proof", "Use another picture"] });
      await judgeOpenQuestions(room, db);
      expect(db.getDecision(card.id)?.status).toBe("open");
      isThere = true;
      vi.useFakeTimers({ now: Date.now() + 61 * 60_000, toFake: ["Date"] });
      try {
        await judgeOpenQuestions(room, db);
      } finally {
        vi.useRealTimers();
      }
      expect(db.getDecision(card.id)).toBeNull();
    });

    it.each([
      ["nobody reads it at all", () => new Error("no AI")],
      ["nobody reads it in his place", (prompt: string) => (prompt.includes("never to be asked who may use") ? ONLY_RIGHTS : new Error("no AI"))],
    ])("where %s, and the next try comes an hour later, not every 10 minutes", async (_what, says) => {
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        const { db, room, ask, rightsAsked, asked } = withManager(says);
        const card = ask({ ...LOBBY, choices: [...LOBBY.choices], ownerGate: "financial_spend" });
        const triesUntil = async (minutes: number) => {
          for (let i = 0; i < minutes; i += 1) {
            vi.advanceTimersByTime(60_000);
            await judgeOpenQuestions(room, db);
          }
          return rightsAsked.length + asked.length;
        };
        const first = await triesUntil(1);
        expect(first).toBeGreaterThan(0);
        // What it needs besides is asked for right away; after that it is quiet.
        const quiet = await triesUntil(5);
        expect(await triesUntil(50)).toBe(quiet);
        expect(await triesUntil(15)).toBeGreaterThan(quiet);
        expect(db.getDecision(card.id)?.status).toBe("open");
      } finally {
        vi.useRealTimers();
      }
    });

    it("until an AI can read it, also where another card fails first in every round", async () => {
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      try {
        const { db, room, ask } = withManager((prompt) => (prompt.includes("falcon") ? new Error("refused") : ONLY_RIGHTS));
        const card = ask({ ...LOBBY, choices: [...LOBBY.choices] });
        ask({ prompt: "May we keep the falcon?", choices: ["Yes", "No"], ownerGate: "legal_or_policy" });
        for (let i = 0; i < 5; i += 1) {
          await judgeOpenQuestions(room, db);
          vi.advanceTimersByTime(60_000);
        }
        expect(db.getDecision(card.id)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("the team goes on with its own recommendation, he can still change it, and the work that rested starts", async () => {
    const { db, room, ask, resting } = withManager(TEAMS);
    const card = ask({ prompt: "Shall the list be sorted by name?", choices: ["Yes", "No"], recommendedChoices: ["Yes"] });
    const taskId = resting(card.id);
    await judgeOpenQuestions(room, db);
    expect(db.getDecision(card.id)).toMatchObject({ status: "open", blocking: false, appliedChoice: "Yes", ownerGate: "none" });
    // Nothing waits for the answer any more: its start was tried at once.
    expect(db.getTaskStartState(taskId).retry?.questionId).toBeUndefined();
    expect(told(room).filter((text) => text.includes("[YOURS TO DECIDE]"))).toHaveLength(1);
  });

  it("without a recommendation its manager decides; if nobody can be told, the owner keeps it", async () => {
    const { db, room, ask } = withManager(TEAMS);
    const card = ask({ prompt: "Shall the list be sorted by name?", choices: ["Yes", "No"] });
    await judgeOpenQuestions(room, db);
    expect(isAskedNow(db.getDecision(card.id)!)).toBe(false);
    expect(told(room)[0]).toContain("settled");

    const other = withManager(TEAMS);
    Object.assign(other.room.sdk.threads, { send: vi.fn(async () => Promise.reject(new Error("offline"))) });
    const kept = other.ask({ prompt: "Shall the list be sorted by name?", choices: ["Yes", "No"] });
    await judgeOpenQuestions(other.room, other.db);
    expect(isAskedNow(other.db.getDecision(kept.id)!)).toBe(true);
  });

  it("each question is read once; what is his stays with him", async () => {
    const { db, room, ask, asked } = withManager({ decision: "financial_spend", clear: true });
    const card = ask();
    await judgeOpenQuestions(room, db);
    await judgeOpenQuestions(room, db);
    expect(asked).toHaveLength(1);
    expect(db.getDecision(card.id)).toMatchObject({ blocking: true, ownerGate: "financial_spend" });
    expect(told(room)).toEqual([]);
  });

  it("when no AI can read it, it is tried again an hour later, not every minute", async () => {
    const { db, room, ask, asked } = withManager(new Error("no answer"));
    ask();
    const now = Date.now();
    await judgeOpenQuestions(room, db, now);
    const first = asked.length;
    await judgeOpenQuestions(room, db, now + 60_000);
    expect(asked).toHaveLength(first);
    await judgeOpenQuestions(room, db, now + 61 * 60_000);
    expect(asked.length).toBeGreaterThan(first);
  });

  it("an AI that takes long to read them does not hold up the check of each minute", async () => {
    const { db, room, ask } = withManager(TEAMS);
    ask();
    let reads = 0;
    Object.assign(room, { experimental_aiServices: { complete: () => new Promise(() => void (reads += 1)) } });
    await runWatchdogSweep(room, db);
    expect(reads).toBe(1);
  }, 5_000);

  it("he who wants to be asked about everything keeps his questions, and so does a paused project", async () => {
    for (const [change, readings] of [
      [{ capabilityPolicy: { autoAnswerRoutineQuestions: false } }, 1],
      [{ pausedByOwner: true }, 0],
    ] as const) {
      const { db, room, ask, asked } = withManager(TEAMS);
      db.updateProjectProfile({ projectId: "p1", ...change });
      const card = ask({ choices: ["Yes", "No"], recommendedChoices: ["Yes"], recommendation: "Yes is safe." });
      await judgeOpenQuestions(room, db);
      expect(asked).toHaveLength(readings);
      expect(db.getDecision(card.id)).toMatchObject({ status: "open", blocking: true, appliedChoice: null, recommendation: "Yes is safe." });
      expect(isAskedNow(db.getDecision(card.id)!)).toBe(true);
      expect(told(room)).toEqual([]);
    }
  });

  it("the card learns what its answers need and stop; its text stays, and nobody is told", async () => {
    const [none, yes] = ["I saw nothing, follow it up yourselves", "It was allowed, I will attach the message"];
    const { db, room, ask } = withManager({ decision: "legal_or_policy", clear: false, unclear: "all of it", needsMore: [2], stopsWork: [] });
    const card = ask({ prompt: "Did you see a notice?", choices: [none, yes], recommendation: "Tell us.", choiceIntents: ["hold", "recheck"] });
    expect(db.getDecision(card.id)).toMatchObject({ stopsWork: [none] });
    await judgeOpenQuestions(room, db);
    const read = db.getDecision(card.id)!;
    expect(read).toMatchObject({ ...card, ownerGate: "legal_or_policy", needsWords: [yes], stopsWork: [] });
    expect(db.getChoiceIntents("decisions", card.id).map((m) => m.intent)).toEqual(["continue", "recheck"]);
    expect(told(room)).toEqual([]);
  });

  it("without the reader's lists the marks and the words stay as they are", async () => {
    const later = "Not now, I will say when";
    const own = "Use the text I write";
    const { db, room, ask } = withManager({ decision: "legal_or_policy", clear: true });
    const [marked, plain] = [["hold", "recheck"] as OwnerAnswerIntent[], undefined].map((choiceIntents) => ask({ choices: [later, own], choiceIntents }));
    await judgeOpenQuestions(room, db);
    expect(db.getDecision(marked!.id)).toMatchObject({ stopsWork: [later], needsWords: [own] });
    expect(db.getDecision(plain!.id)).toMatchObject({ needsWords: [own] });
    expect(db.getChoiceIntents("decisions", plain!.id)).toEqual([]);
  });

  it("a gate that is stored already stays, and the question stays his", async () => {
    const { db, room, ask, asked } = withManager({ ...TEAMS, needsMore: [], stopsWork: [2] });
    const card = ask({ ownerGate: "financial_spend", recommendedChoices: [CLEAR.choices[0]!] });
    await judgeOpenQuestions(room, db);
    await judgeOpenQuestions(room, db);
    expect(asked).toHaveLength(1);
    expect(db.getDecision(card.id)).toMatchObject({ blocking: true, ownerGate: "financial_spend", needsWords: [], stopsWork: [CLEAR.choices[1]] });
    expect(told(room)).toEqual([]);
  });

  it("a few in every run, and never two runs at once", async () => {
    const { db, room, ask, asked } = withManager({ decision: "financial_spend", clear: true });
    for (let n = 1; n <= 5; n++) ask({ prompt: `Shall we pay for ${n} more months?` });
    await Promise.all([judgeOpenQuestions(room, db), judgeOpenQuestions(room, db)]);
    expect(asked).toHaveLength(3);
    await judgeOpenQuestions(room, db);
    await judgeOpenQuestions(room, db);
    expect(asked).toHaveLength(5);
    expect(new Set(asked).size).toBe(5);
  });

  it("when one could not be read, the others wait for the next run", async () => {
    // Two questions of the same moment have no order of their own: the one that comes first cannot be read.
    let first = "";
    const { db, room, ask, asked } = withManager((prompt) => {
      const shop = /Shop [AB]/.exec(prompt)![0];
      first ||= shop;
      return shop === first ? new Error("no answer") : { decision: "financial_spend", clear: true };
    });
    const cards = ["Shop A", "Shop B"].map((shop) => ({ shop, id: ask({ prompt: `Shall we pay for ${shop}?` }).id }));
    await judgeOpenQuestions(room, db);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((prompt) => prompt.includes(first))).toBe(true);
    await judgeOpenQuestions(room, db);
    for (const { shop, id } of cards) expect(db.getDecision(id)!.ownerGate).toBe(shop === first ? undefined : "financial_spend");
  });

  it("an answer or a new wording that comes while it is read is not touched", async () => {
    for (const [change, forRights] of [["answered", true], ["answered", false], ["sent back", true], ["sent back", false]] as const) {
      clearRightsRequestState();
      const it = withManager((prompt) => {
        if (prompt.includes("never to be asked who may use") !== forRights) return TEAMS;
        if (change === "answered") it.db.answerDecision(card.id, "Yes");
        else it.db.setDecisionSentBack(card.id, Date.now());
        return { ...TEAMS, onlyRights: forRights };
      });
      const card = it.ask({ choices: ["Yes", "No"], recommendedChoices: ["No"] });
      await judgeOpenQuestions(it.room, it.db);
      expect([it.rightsAsked.length, it.asked.length]).toEqual([1, 1]);
      expect(it.db.getDecision(card.id)).toMatchObject({ appliedChoice: null, prompt: card.prompt });
      expect(it.db.getDecision(card.id)!.ownerGate).toBeUndefined();
      expect(told(it.room)).toEqual([]);
    }
  });

  it("a question of the whole board about rights is taken away too, and the chat that asked it hears it", async () => {
    const { db, room, ask } = withManager({ ...TEAMS, onlyRights: true });
    db.setGmThreadId("thr_his_manager");
    const { id } = ask({ projectId: null, prompt: "Do you have proof that you own the music of the game?", ownerGate: "legal_or_policy" });
    await judgeOpenQuestions(room, db);
    expect(db.getDecision(id)).toBeNull();
    const { calls } = vi.mocked(room.sdk.threads.send).mock;
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ threadId: "thr_his_manager", input: [{ text: expect.stringMatching(/own the music[^]*RIGHTS_ARE_YOURS/) }] });
  });

  it("a question of the whole board is read too and stays with him", async () => {
    const { db, room, ask, asked } = withManager({ ...TEAMS, needsMore: [1] });
    const card = ask({ projectId: null, choices: ["The name I choose", "Keep the name"], recommendedChoices: ["Keep the name"] });
    await judgeOpenQuestions(room, db);
    await judgeOpenQuestions(room, db);
    expect(asked).toHaveLength(1);
    expect(db.getDecision(card.id)).toMatchObject({ blocking: true, ownerGate: "none", needsWords: ["The name I choose"] });
    expect(told(room)).toEqual([]);
  });
});

describe("a question is written again or taken back", () => {
  it("the tasks that rested for the old question rest for the new one", () => {
    const { db, ask, resting } = setup();
    const old = ask();
    const taskId = resting(old.id);
    const next = ask({ prompt: "May the server be slow tonight?" });
    replaceQuestion(db, old, next);
    expect(db.getDecision(old.id)).toBeNull();
    expect(db.getTask(taskId)!.startWait).toMatchObject({ code: "held", questionId: next.id });
    expect(db.getTaskStartState(taskId).retry).toMatchObject({ code: "held", questionId: next.id });
  });

  it("a question that no longer holds the work lets them start", () => {
    const { db, ask, resting } = setup();
    const old = ask();
    const taskId = resting(old.id);
    replaceQuestion(db, old, ask({ blocking: false }));
    expect(db.getTask(taskId)!.startWait).toBeNull();
    expect(db.getTaskStartState(taskId).retry).toBeNull();
  });

  it("the manager settles what is his: the card is gone, the task may start, the owner can read it", async () => {
    const { db, room, ask, resting } = setup({ decision: "none", clear: true });
    const card = ask({ prompt: "May the team look at the picture in its own preview?" });
    const taskId = resting(card.id);
    expect(await settleQuestion(room, db, card, "The team uses the picture in its preview.")).toBeNull();
    expect(db.listOpenDecisions()).toEqual([]);
    expect(db.getTaskStartState(taskId).retry).toBeNull();
    expect(db.getSnapshot().activity.find((a) => a.kind === "question_settled")!.summary).toContain("The team uses the picture");
  });

  it.each<[Reading | Error | undefined]>([[{ decision: "financial_spend", clear: true, why: "It costs money." }], [new Error("quota")], [undefined]])(
    "never settles what may be the owner's (%#)",
    async (reading) => {
      const { db, room, ask, resting } = setup(reading);
      const card = ask();
      const taskId = resting(card.id);
      expect(await settleQuestion(room, db, card, "We go on.")).toContain("THE_OWNERS_DECISION");
      expect(db.getDecision(card.id)!.status).toBe("open");
      expect(db.getTaskStartState(taskId).retry).toMatchObject({ questionId: card.id });
    },
  );

  describe("a manager takes back what he has sent back", () => {
    const PRICE = "The better host costs 20 dollars a month from the first day.";
    /** In his place somebody finds his money in it wherever the price stands. */
    const seesPrice = (prompt: string) => ({ decision: prompt.includes("20 dollars a month") ? "financial_spend" : "none", clear: true }) as const;
    const SHORT = "May we go on with the better host?";
    const layout = (...subtitles: string[]) =>
      ({ version: 1, archetype: "general_clarification", generatedBy: "agent_supplied", generatedAt: 1, blocks: subtitles.map((subtitle) => ({ type: "summary_header", title: "The host", subtitle })) }) as InteractionUiSpec;
    const obstacle = (it: ReturnType<typeof setup>, { rawDetails = "", uiSpec = null, ...known }: Partial<EscalationItem> = {}) => {
      const task = it.db.createTask({ projectId: "p1", title: "Put the shop online" });
      const { id } = it.db.createEscalation({ projectId: "p1", taskId: task.id, workerThreadId: null, level: "human", obstacleSummary: SHORT, rawDetails, choices: ["Yes", "No"] });
      it.db.updateEscalation(id, { ownerGate: "financial_spend", plainSummary: SHORT, whyHumanNeeded: "Only he can say it.", ...known });
      it.db.updateEscalationUiSpec(id, uiSpec);
      expect(it.db.getEscalation(id)!.uiSpec).toEqual(uiSpec);
      return { take: () => takeObstacleBack(it.room, it.db, it.db.getEscalation(id)!), level: () => it.db.getEscalation(id)!.level };
    };

    it.each([
      ["in the details", { rawDetails: `${"The page opens slowly. ".repeat(200)}${PRICE}` }],
      ["in the words of the agent", { obstacleSummary: PRICE }],
      ["in the advice", { recommendedAction: PRICE }],
      ["in the layout", { uiSpec: layout(PRICE) }],
    ])("an obstacle whose price stands only %s stays with him", async (_where, known) => {
      const { take, level } = obstacle(setup(seesPrice), known);
      expect(await take()).toContain("THE_OWNERS_DECISION");
      expect(level()).toBe("human");
    });

    it("an obstacle that nobody can read to its end stays with him, one without anything of his does not", async () => {
      const long = setup(seesPrice);
      const pages = Array.from({ length: 11 }, (_, i) => `Page ${i} opens slowly. ${"It took 9 seconds. ".repeat(12)}`);
      const tooLong = obstacle(long, { rawDetails: "It took 9 seconds. ".repeat(400), uiSpec: layout(...pages, PRICE) });
      expect(await tooLong.take()).toContain("Nobody could check");
      expect([tooLong.level(), long.asked]).toEqual(["human", []]);
      const free = obstacle(setup(seesPrice), { rawDetails: "The better host is free for us." });
      expect(await free.take()).toBeNull();
      expect(free.level()).toBe("executive_gm");
    });

    it("a question whose price stands only in the details stays with him", async () => {
      const { db, room, ask } = setup(seesPrice);
      const card = ask({ prompt: SHORT, choices: ["Yes", "No"], details: PRICE, ownerGate: "financial_spend" });
      expect(await settleQuestion(room, db, card, "We take it.")).toContain("THE_OWNERS_DECISION");
      expect(db.getDecision(card.id)?.status).toBe("open");
    });
  });

  it("an answered question, one of another project and the final approval cannot be replaced", () => {
    const { db, ask } = setup();
    const answered = ask();
    db.answerDecision(answered.id, "Tonight", { selectedChoices: ["Tonight after midnight"] });
    expect(questionToReplace(db, answered.id, "p1").error).toContain("QUESTION_NOT_OPEN");
    expect(questionToReplace(db, ask().id, "p2").error).toContain("QUESTION_NOT_OPEN");
    const final = ask({ prompt: "Do you accept the finished shop?" });
    db.setFinalRound("p1", { decisionId: final.id, doneCount: 1 } as never);
    expect(questionToReplace(db, final.id, "p1").error).toContain("THE_BOARDS_QUESTION");
  });

  it("the board's question about its page is not the manager's to replace", () => {
    const { db } = setup();
    const page = db.askDecision({ projectId: null, prompt: "Publish the page?", choices: ["Yes", "No"], category: "approval", blocking: true });
    db.setMeta("site_request_json", JSON.stringify({ decisionId: page.id, slug: "board", isPublic: true, yes: "Yes" }));
    expect(questionToReplace(db, page.id, null).error).toContain("THE_BOARDS_QUESTION");
  });

  it("while it is written again he is not asked; if nobody does it, he gets the old one back", () => {
    const { db, ask } = setup();
    const { id } = ask();
    db.setDecisionSentBack(id, Date.now());
    expect([isAskedNow(db.getDecision(id)!), decisionWaitsForOwner(db.getDecision(id)!)]).toEqual([false, false]);
    db.setDecisionSentBack(id, Date.now() - REWRITE_TAKES_AT_MOST_MS - 1);
    expect(isAskedNow(db.getDecision(id)!)).toBe(true);
  });
});
