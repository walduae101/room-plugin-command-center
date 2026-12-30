// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import { fireEvent, within } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  classifyOwnerBusinessGate,
  detectAutonomousProjectDeadlock,
  detectHoldOrIncompleteEvidence,
  isStagingOrPreviewDeploy,
} from "../src/shared/governance-policy";
import { SIGNING_RULE } from "../src/shared/owner-gates";
import { defaultCapabilityPolicyForMode } from "../src/shared/ui-model";
import {
  autoResolveAutonomousInteractions,
  classifyPendingInteraction,
  clearInteractionBridgeState,
  isDestructiveOrOwnerGateApproval,
  listCachedPendingInteractions,
  syncThreadPendingInteractions,
} from "../src/server/interaction-bridge";
import {
  L2_TIMEOUT_MS,
  MAX_SELF_HEAL_CYCLES,
  isGenuineHumanWallText,
  sweepTimedOutEscalations,
} from "../src/server/escalations";
import {
  FULL_AUTONOMOUS_MANDATE,
  clearAutonomousContinuationState,
  ensureExecutiveGmThread,
  ensureProjectGmThread,
  handleThreadEvent,
  healFullAutonomousProjects,
  kickAutoSwarmQueue,
  migrateLegacyDependencyHolds,
  verifyGoalCompletionOrContinue,
} from "../src/server/orchestrator";
import { clearRightsRequestState } from "../src/server/proof-of-rights";
import { TeamMayUse } from "../src/app/TeamMayUse";
import { letCount } from "./by-hand";

function makeRoom(opts?: {
  interactions?: unknown[];
  threadStatus?: string;
  threadOutput?: string;
}) {
  const sent: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  const spawned: Array<Record<string, unknown>> = [];
  const resolvedInteractions: Array<Record<string, unknown>> = [];
  const respondedInteractions: Array<Record<string, unknown>> = [];
  const published: Array<{ channel: string; payload: unknown }> = [];
  let seq = 0;

  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: {
      publish: (channel: string, payload: unknown) => {
        published.push({ channel, payload });
      },
    },
    sdk: {
      projects: {
        list: vi.fn(async () => [
          { id: "proj_maj", name: "Meridian", kind: "standard" },
          { id: "proj_personal", name: "Personal", kind: "personal" },
        ]),
      },
      threads: {
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          seq += 1;
          spawned.push(args);
          return makeThreadResponse({
            id: `thr_spawn_${seq}`,
            projectId: String(args.projectId ?? "proj_maj"),
            environmentId: `env_${seq}`,
            title: String(args.title ?? ""),
          });
        }),
        send: vi.fn(async (args: Record<string, unknown>) => {
          sent.push(args);
          return { ok: true };
        }),
        get: vi.fn(async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_maj",
            archivedAt: null,
            deletedAt: null,
            status: opts?.threadStatus ?? "idle",
          } as never),
        ),
        stop: vi.fn(async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          return { ok: true };
        }),
        output: vi.fn(async () => ({ output: opts?.threadOutput ?? "" })),
        update: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
        experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        })),
        interactions: {
          list: vi.fn(async () => opts?.interactions ?? []),
          resolve: vi.fn(async (args: Record<string, unknown>) => {
            resolvedInteractions.push(args);
            return { ok: true };
          }),
          respond: vi.fn(async (args: Record<string, unknown>) => {
            respondedInteractions.push(args);
            return { ok: true };
          }),
        },
      },
      environments: {
        diffFiles: vi.fn(async () => ({ files: [] })),
      },
    },
  };

  return {
    room: room as never,
    sent,
    stopped,
    spawned,
    resolvedInteractions,
    respondedInteractions,
    published,
  };
}

describe("True Full Autonomy (Overnight Zero-Babysitting)", () => {
  afterEach(() => {
    clearInteractionBridgeState();
    clearAutonomousContinuationState();
  });

  it("lets the team answer and repair in every mode, permissions and staging only in full_autonomous, and clamps maxAutoRevisions to 6", () => {
    const full = defaultCapabilityPolicyForMode("full_autonomous");
    expect(full.defaultPermissionMode).toBe("full");
    expect(full.autoApproveSafeInteractions).toBe(true);
    expect(full.autoAnswerRoutineQuestions).toBe(true);
    expect(full.autoContinuePrematureIdle).toBe(true);
    expect(full.neverEscalateCodeBugsToHuman).toBe(true);
    expect(full.allowStagingDeploys).toBe(true);

    const gated = defaultCapabilityPolicyForMode("autopilot_gated");
    expect(gated.autoApproveSafeInteractions).toBe(false);
    expect(gated.autoAnswerRoutineQuestions).toBe(true);
    expect(gated.autoContinuePrematureIdle).toBe(false);
    expect(gated.neverEscalateCodeBugsToHuman).toBe(true);
    expect(gated.allowStagingDeploys).toBe(false);

    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_a", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_a",
      autonomyMode: "supervised",
      capabilityPolicy: { allowBrowserAutomation: true },
      maxAutoRevisions: 9,
    });
    expect(db.getProject("proj_a")?.maxAutoRevisions).toBe(6);

    const switched = db.updateProjectProfile({
      projectId: "proj_a",
      autonomyMode: "full_autonomous",
    });
    expect(switched.capabilityPolicy?.defaultPermissionMode).toBe("full");
    expect(switched.capabilityPolicy?.autoApproveSafeInteractions).toBe(true);
    expect(switched.capabilityPolicy?.allowStagingDeploys).toBe(true);
    sqlite.close();
  });

  it("allows staging/preview deploys while protecting production releases, financial spend, and keys (Decision 1. ب)", () => {
    expect(isStagingOrPreviewDeploy("Deploy build to staging preview env")).toBe(true);
    expect(isStagingOrPreviewDeploy("نشر تجريبي للمعاينة على خادم الاختبار")).toBe(true);
    expect(isStagingOrPreviewDeploy("Deploy staging and production release")).toBe(false);

    expect(
      classifyOwnerBusinessGate({
        title: "Deploy staging preview build for QA verification",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "نشر تجريبي داخلي للمعاينة",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "Production release to Google Play Store submission",
      }).requiresOwner,
    ).toBe(true);
    expect(
      classifyOwnerBusinessGate({
        title: "شراء خطة استضافة مدفوعة وتفعيل فوترة حقيقية",
      }).requiresOwner,
    ).toBe(true);
  });

  it("does not let historical HOLD notes override a clean Critic pass and detects paused_without_owner", () => {
    expect(
      detectHoldOrIncompleteEvidence({
        criticVerdict: "pass",
        criticSummary: "All scoped checks passed 18/18 with zero errors.",
        evidenceSummaries: ["ملاحظة قديمة: فشل 1 سابق ومع بقاء HOLD للنشر العام."],
        caveats: ["HOLD للنص والصوت"],
      }).isHold,
    ).toBe(false);

    expect(
      detectAutonomousProjectDeadlock({
        project: {
          projectId: "proj_maj",
          status: "paused",
          autonomyMode: "full_autonomous",
          autoAdvancePipeline: true,
          pausedByOwner: false,
        },
        tasks: [
          { id: "t1", projectId: "proj_maj", stage: "backlog", ownerKind: "agent", lastError: null },
        ],
        escalations: [],
        decisions: [],
        subtasks: [],
      }),
    ).toMatchObject({ deadlocked: true, kind: "paused_without_owner", backlogAgentIds: ["t1"] });

    // Owner-paused projects remain excluded
    expect(
      detectAutonomousProjectDeadlock({
        project: {
          projectId: "proj_maj",
          status: "paused",
          autonomyMode: "full_autonomous",
          autoAdvancePipeline: true,
          pausedByOwner: true,
        },
        tasks: [
          { id: "t1", projectId: "proj_maj", stage: "backlog", ownerKind: "agent", lastError: null },
        ],
        escalations: [],
        decisions: [],
        subtasks: [],
      }).deadlocked,
    ).toBe(false);
  });

  describe("an agent that asks itself about rights", () => {
    const question = (id: string, prompt: string, options: string[], allowFreeText: boolean) => ({
      id, prompt, allowFreeText, multiSelect: false, options: options.map((label, i) => ({ value: `o${i}`, label })),
    });
    const RIGHTS = "Do you have the right to use the picture in the lobby?";
    const MADE_BY = "Did you make this picture yourself?";
    /** What the board answers, with an AI that takes `RIGHTS` and `MADE_BY` for questions about rights. */
    async function answersTo(questions: object[], capabilityPolicy: object = {}, { isOffline = false, thread = "thr_w1" } = {}) {
      clearRightsRequestState();
      const db = new ExecutiveCenterDb(new Database(":memory:"));
      db.syncProjects([{ id: "proj_maj", name: "Meridian", kind: "standard" }]);
      db.updateProjectProfile({ projectId: "proj_maj", autonomyMode: "full_autonomous", status: "active", capabilityPolicy });
      const task = db.createTask({ projectId: "proj_maj", title: "Build the lobby" });
      db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_w1" }, "owner");
      const made = makeRoom({ interactions: [{ id: "int_q", status: "pending", payload: { kind: "user_question", questions } }] });
      Object.assign(made.room, {
        experimental_aiServices: {
          complete: async ({ prompt }: { prompt: string }) => {
            if (isOffline) throw new Error("offline");
            return prompt.includes("never to be asked who may use") ? { hisPart: "", onlyRights: prompt.includes(RIGHTS) || prompt.includes(MADE_BY) } : {};
          },
        },
      });
      db.setGmThreadId("thr_exec");
      const { resolvedIds } = await autoResolveAutonomousInteractions(made.room, db, thread);
      const resolution = made.resolvedInteractions[0]?.resolution as { answers?: Record<string, { selected: string[]; freeText?: string }> } | undefined;
      return { isAnswered: resolvedIds.length === 1, answers: resolution?.answers, told: JSON.stringify(made.sent) };
    }

    it("hears the rule, also where the owner answers routine questions himself", async () => {
      for (const policy of [{}, { autoAnswerRoutineQuestions: false }]) {
        const { isAnswered, answers } = await answersTo([question("q1", RIGHTS, ["Yes, I have the right", "No"], true)], policy);
        expect(isAnswered).toBe(true);
        expect(answers?.q1).toEqual({ selected: [], freeText: expect.stringContaining("RIGHTS_ARE_YOURS") });
      }
    });

    it("is not given a guess as an answer when no AI can read it: the first option can be the order to remove the thing", async () => {
      const offline = { isOffline: true };
      const PROOF = "Do you have proof that you own the picture in the lobby?";
      for (const options of [["No, remove the picture", "Yes, I have proof"], ["احذفوا الصورة", "نعم، لدي إثبات"]]) {
        const { isAnswered, answers, told } = await answersTo([question("q1", PROOF, options, false)], {}, offline);
        expect(isAnswered).toBe(true);
        expect(answers?.q1).toEqual({ selected: ["o1"] });
        expect(told).toContain("The board answered it, not the owner");
        expect(told).toContain("If your question was about something else");
      }
      const inWords = await answersTo([question("q1", PROOF, ["Yes", "No"], true)], {}, offline);
      expect(inWords.answers?.q1?.freeText).toMatch(/^RIGHTS_ARE_YOURS.*If your question was about something else/);
      // One that would have reached him anyway goes to him: it may be a contract.
      expect((await answersTo([question("q1", PROOF, ["Yes", "No"], true)], { autoAnswerRoutineQuestions: false }, offline)).isAnswered).toBe(false);
      expect((await answersTo([question("q1", "Shall we sign the contract for the rights?", ["Yes", "No"], true)], {}, offline)).isAnswered).toBe(false);
    });

    it("a technical question that no AI can read goes on by what its agent recommends", async () => {
      const offline = { isOffline: true };
      const FROM_ENV = "Does the default value come from the env file?";
      const pick = async (prompt: string, options: string[]) => (await answersTo([question("q1", prompt, options, false)], {}, offline)).answers?.q1?.selected;
      expect(await pick(`${FROM_ENV} Go on?`, ["No, stop here", "Yes, go on (recommended)"])).toEqual(["o1"]);
      for (const mark of ["(my recommendation)", "(default)"]) expect(await pick(FROM_ENV, ["Overwrite every file", `Keep the files ${mark}`])).toEqual(["o1"]);
      const size = question("q2", "Which size do we take?", ["Big", "Small (recommended)"], false);
      const both = await answersTo([question("q1", FROM_ENV, ["Yes", "No"], false), size], {}, offline);
      expect(both.answers?.q2).toEqual({ selected: ["o1"] });
      // A form that takes no answer at all stops nothing else.
      expect((await answersTo([question("q1", FROM_ENV, [], false)], {}, offline)).isAnswered).toBe(false);
      // Never what it warns against, an order to give the thing up or a claim of a right.
      const PROOF = "Is there a proof for the picture in the lobby?";
      for (const other of ["Overwrite it (not recommended)", "Overwrite it (not the recommended way)", "استبدال الملف (غير موصى به)", "Remove the picture (recommended)", "I have the licence (recommended)"]) {
        expect(await pick(PROOF, ["Not known", other])).toEqual(["o0"]);
      }
    });

    it.each(["Release it now?", "Then put it out for everybody tonight?", "Shall we launch?", "هل أنزله للناس الليلة؟"])("no AI can read it: what stands beside it is not answered in his name (%s)", async (release) => {
      for (const isTurned of [false, true]) {
        const form = (hasWords: boolean) => {
          const both = [question("q1", "Is there a licence for the song in the update?", ["Yes", "No"], hasWords), question("q2", release, ["Yes (recommended)", "No"], hasWords)];
          return isTurned ? both.reverse() : both;
        };
        expect((await answersTo(form(false), {}, { isOffline: true })).isAnswered).toBe(false);
        // Where the words name the release, he sees the form.
        const { isAnswered, answers } = await answersTo(form(true), {}, { isOffline: true });
        if (isAnswered) expect(answers?.q2).toEqual({ selected: [], freeText: expect.stringContaining("NOT ANSWERED") });
        else expect([release, isTurned]).toEqual(["Release it now?", false]);
      }
    });

    it("hears the rule as the Executive GM too, whose other questions stay the owner's", async () => {
      const [gm, chat] = [{ thread: "thr_exec" }, { thread: "thr_his_own_chat" }];
      const other = question("q2", "Which of the 2 games comes first?", ["Cards", "Words"], true);
      const alone = await answersTo([question("q1", MADE_BY, ["Yes", "No"], true)], {}, gm);
      expect(alone.answers?.q1?.freeText).toContain("RIGHTS_ARE_YOURS");
      const both = await answersTo([question("q1", MADE_BY, ["Yes", "No"], true), other], {}, gm);
      expect(both.answers?.q1?.freeText).toContain("RIGHTS_ARE_YOURS");
      expect(both.answers?.q2?.freeText).toContain("NOT ANSWERED");
      expect((await answersTo([other], {}, gm)).isAnswered).toBe(false);
      expect((await answersTo([question("q1", MADE_BY, ["Yes", "No"], true)], {}, { ...gm, isOffline: true })).isAnswered).toBe(false);
      // A chat that is not the board's is nobody's business here.
      expect((await answersTo([question("q1", MADE_BY, ["Yes", "No"], true)], {}, chat)).isAnswered).toBe(false);
    });

    it.each([
      ["four forms that wait are read at the same time, the one of the Executive GM as well", 4, false],
      ["of more forms that wait no more than four are read at the same time, and all are answered", 11, false],
      ["when no AI can read one of the first four, the others are not tried in the same round", 11, true],
    ])("%s", async (_what, count, isOffline) => {
      clearRightsRequestState();
      const db = new ExecutiveCenterDb(new Database(":memory:"));
      db.syncProjects([{ id: "proj_maj", name: "Meridian", kind: "standard" }]);
      db.updateProjectProfile({ projectId: "proj_maj", autonomyMode: "full_autonomous", status: "active" });
      db.setGmThreadId("thr_exec");
      const threads = [...Array.from({ length: count - 1 }, (_, i) => `thr_w${i}`), "thr_exec"];
      for (const [i, thread] of threads.slice(0, -1).entries()) {
        const task = db.createTask({ projectId: "proj_maj", title: `Build room ${i}` });
        db.updateTask(task.id, { stage: "doing", activeThreadId: thread }, "owner");
      }
      let asked = 0;
      let mostAtOnce = 0;
      const resolved: string[] = [];
      const read = new Set<string>();
      const { room } = makeRoom({});
      Object.assign(room, {
        experimental_aiServices: {
          complete: async ({ prompt }: { prompt: string }) => {
            asked += 1;
            mostAtOnce = Math.max(mostAtOnce, asked);
            read.add(/\(thr_\w+\)/.exec(prompt)![0]);
            await new Promise((resolve) => setTimeout(resolve, 50));
            asked -= 1;
            if (isOffline) throw new Error("offline");
            return { hisPart: "", onlyRights: true };
          },
        },
      });
      Object.assign((room as { sdk: { threads: object } }).sdk.threads, {
        interactions: {
          list: async ({ threadId }: { threadId: string }) =>
            [{ id: `int_${threadId}`, status: "pending", payload: { kind: "user_question", questions: [question("q1", `${RIGHTS} (${threadId})`, ["Yes", "No"], true)] } }],
          resolve: async ({ interactionId }: { interactionId: string }) => void resolved.push(interactionId),
        },
      });
      for (const thread of threads) await syncThreadPendingInteractions(room, db, thread);
      await autoResolveAutonomousInteractions(room, db);
      expect(mostAtOnce).toBe(4);
      expect(read.size).toBe(isOffline ? 4 : count);
      expect(resolved.sort()).toEqual(isOffline ? [] : threads.map((thread) => `int_${thread}`).sort());
    });

    it("hears it in everyday words too, wherever the question would reach him", async () => {
      const owned = await answersTo([question("q1", MADE_BY, ["Yes", "No"], true)], { autoAnswerRoutineQuestions: false });
      expect(owned.answers?.q1?.freeText).toContain("RIGHTS_ARE_YOURS");
      const besideAPayment = await answersTo([question("q1", MADE_BY, ["Yes", "No"], true), question("q2", "Shall we buy the plan for 20 USD?", ["Yes", "No"], true)]);
      expect(besideAPayment.answers?.q1?.freeText).toContain("RIGHTS_ARE_YOURS");
      expect(besideAPayment.answers?.q2?.freeText).toContain("NOT ANSWERED");
    });

    it.each([
      ["what claims nothing and gives nothing up", ["Yes, I have the right", "Use another picture", "Not decided"], "o1"],
      ["never the order to give the thing up", ["I hold the rights", "No, remove the picture"], "o0"],
      ["never the order to give the thing up", ["أنا رسمتها", "احذفوا الصورة"], "o0"],
      ["a no in the words of the yes", ["Yes, I have proof", "No, I have no proof"], "o1"],
      ["a no in the words of the yes", ["نعم، لدي إثبات", "لا، ليس لدي إثبات"], "o1"],
      ["any, where all claim something", ["It is mine", "I made it myself"], "o0"],
    ])("a form without room for words gets an option, and the agent hears that it means nothing: %s", async (_why, options, picked) => {
      const { isAnswered, answers, told } = await answersTo([question("q1", RIGHTS, options, false)]);
      expect(isAnswered).toBe(true);
      expect(answers?.q1).toEqual({ selected: [picked] });
      expect(told).toContain("The board answered it, not the owner");
      expect(told).toContain("RIGHTS_ARE_YOURS");
    });

    const ON_INSTAGRAM = "Do you have the right to use the picture in the lobby? It is for our video on Instagram.";
    it.each([
      ["a code", RIGHTS, "Please enter your 2FA OTP code for App Store Connect", ["Yes (recommended)", "No"]],
      ["a release that only the other question names", ON_INSTAGRAM, "Shall we go ahead and publish now?", ["Yes (recommended)", "No"]],
      ["the same in Arabic", `${RIGHTS} هي لإعلاننا على إنستغرام.`, "هل نرفعه الآن؟", ["نعم (موصى به)", "لا"]],
      ["a payment that only the other question names", `${RIGHTS} ينتهي ترخيصها يوم الجمعة.`, "هل نجدده؟", ["نعم (موصى به)", "لا"]],
      ["a complaint from outside", RIGHTS, "A singer complained that the lobby voice is hers. What do we tell her?", ["We are sorry (recommended)", "Nothing"]],
      ["an ordinary question", RIGHTS, "Which size do we take?", ["Small (recommended)", "Big"]],
    ])("what stands beside it in one form is asked again by itself: %s", async (_what, rights, prompt, options) => {
      for (const turn of [0, 1]) {
        const form = [question("q1", rights, ["Yes", "No"], true), question("q2", prompt, options, true)];
        const { isAnswered, answers } = await answersTo(turn ? form.reverse() : form);
        expect(isAnswered).toBe(true);
        expect(answers?.q1?.freeText).toContain("RIGHTS_ARE_YOURS");
        expect(answers?.q2).toEqual({ selected: [], freeText: expect.stringMatching(/NOT ANSWERED.*this allows nothing.*by itself/) });
      }
    });

    it.each([
      ["an ordinary choice is answered", "Which size do we take?", ["Small (recommended)", "Big"], "o0"],
      ["a yes or a no stays his", "Shall we go ahead?", ["Yes (recommended)", "No"], null],
      ["a no that orders something stays his", "Should I wait for your go-ahead?", ["Yes, wait for me", "No, publish it now"], null],
      ["the same in Arabic", "هل أنتظر موافقتك؟", ["نعم، انتظر", "لا، انشره الآن"], null],
      ["what the question about rights makes a release stays his", "And the video?", ["Post it now", "Post it on Friday"], null],
    ])("beside it in a form without room for words, %s", async (_what, prompt, options, picked) => {
      const { isAnswered, answers } = await answersTo([question("q1", ON_INSTAGRAM, ["Yes", "No"], false), question("q2", prompt, options, false)]);
      expect(isAnswered).toBe(picked !== null);
      expect(answers?.q2).toEqual(picked ? { selected: [picked] } : undefined);
    });
  });

  it("auto-resolves safe approvals, thread-scoped Computer Use, and routine questions while blocking destructive/sensitive prompts", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_maj", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_maj",
      autonomyMode: "full_autonomous",
      status: "active",
    });
    const task = db.createTask({ projectId: "proj_maj", title: "Verify UI & deploy staging" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_w1" }, "owner");

    const safeCmd = {
      id: "int_safe_cmd",
      status: "pending",
      payload: {
        kind: "approval",
        subject: { kind: "command", command: "npm test && deploy staging preview" },
        availableDecisions: ["allow_once", "allow_for_session", "deny"],
      },
    };
    const badCmd = {
      id: "int_bad_cmd",
      status: "pending",
      payload: {
        kind: "approval",
        subject: { kind: "command", command: "git push --force origin main" },
        availableDecisions: ["allow_once", "deny"],
      },
    };
    const cuSafe = {
      id: "int_cu_safe",
      status: "pending",
      origin: { kind: "plugin", pluginId: "computer-use", rendererId: "computer-use-approval" },
      payload: {
        title: "Allow Computer Use?",
        data: { app: { name: "Chrome" }, purpose: "Verify staging preview page" },
      },
    };
    const cuSensitive = {
      id: "int_cu_key",
      status: "pending",
      origin: { kind: "plugin", pluginId: "computer-use", rendererId: "computer-use-approval" },
      payload: {
        title: "Allow Computer Use?",
        data: { app: { name: "Keychain Access" }, purpose: "Read password" },
      },
    };
    const qRoutine = {
      id: "int_q_routine",
      status: "pending",
      payload: {
        kind: "user_question",
        questions: [
          {
            id: "q1",
            prompt: "Which log format should tests use?",
            allowFreeText: true,
            multiSelect: false,
            options: [
              { value: "json", label: "JSON (recommended)" },
              { value: "text", label: "Plain text" },
            ],
          },
        ],
      },
    };
    const qSensitive = {
      id: "int_q_2fa",
      status: "pending",
      payload: {
        kind: "user_question",
        questions: [
          {
            id: "q2",
            prompt: "Please enter your 2FA OTP code for App Store Connect",
            allowFreeText: true,
            multiSelect: false,
            options: [],
          },
        ],
      },
    };
    const pluginCard = {
      id: "int_plugin",
      status: "pending",
      origin: { kind: "plugin", pluginId: "secrets", rendererId: "secret-entry" },
      payload: { title: "Enter secret" },
    };

    const truncated = classifyPendingInteraction(
      {
        id: "int_trunc",
        status: "pending",
        payload: {
          kind: "approval",
          subject: { kind: "command", command: "echo " + "a".repeat(320) },
          availableDecisions: ["allow_once", "deny"],
        },
      },
      { threadId: "thr_w1", taskId: task.id, projectId: "proj_maj", taskTitle: task.title },
    )!;
    expect(isDestructiveOrOwnerGateApproval(truncated)).toBe(true);

    const { room, resolvedInteractions, respondedInteractions } = makeRoom({
      interactions: [safeCmd, badCmd, cuSafe, cuSensitive, qRoutine, qSensitive, pluginCard],
    });
    const res = await autoResolveAutonomousInteractions(room, db, "thr_w1");
    // Hardened P1-5: only single-action allow_once & routine questions auto-resolve;
    // the use of his computer is never allowed for the owner, and he is not asked for it either.
    expect(res.resolvedIds).toEqual(["int_safe_cmd", "int_q_routine"]);
    expect(res.remaining.map((r) => r.id)).toEqual(["int_bad_cmd", "int_q_2fa", "int_plugin"]);
    const shown = () => listCachedPendingInteractions().map((r) => r.id);
    expect(shown()).not.toContain("int_cu_safe");
    expect(shown()).not.toContain("int_cu_key");

    expect(resolvedInteractions).toContainEqual(
      expect.objectContaining({
        interactionId: "int_safe_cmd",
        resolution: { decision: "allow_once", grantedPermissions: null },
      }),
    );
    expect(respondedInteractions).toHaveLength(0);
    expect(resolvedInteractions).toContainEqual(
      expect.objectContaining({
        interactionId: "int_q_routine",
        resolution: { kind: "user_answer", answers: { q1: { selected: ["json"] } } },
      }),
    );

    // A supervised project allows nothing by itself. Its team only answers what agents ask, unless the owner wants to.
    db.updateProjectProfile({ projectId: "proj_maj", autonomyMode: "supervised" });
    await syncThreadPendingInteractions(room, db, "thr_w1");
    const sup = await autoResolveAutonomousInteractions(room, db, "thr_w1");
    expect(sup.resolvedIds).toEqual(["int_q_routine"]);
    expect(sup.remaining.map((r) => r.id)).toContain("int_safe_cmd");
    expect(shown()).toContain("int_cu_safe");
    db.updateProjectProfile({ projectId: "proj_maj", capabilityPolicy: { autoAnswerRoutineQuestions: false } });
    await syncThreadPendingInteractions(room, db, "thr_w1");
    expect((await autoResolveAutonomousInteractions(room, db, "thr_w1")).resolvedIds).toEqual([]);
    sqlite.close();
  });

  it("answers whether the app may be signed by itself, and nothing else about its key", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_maj", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_maj", autonomyMode: "full_autonomous", status: "active" });
    const task = db.createTask({ projectId: "proj_maj", title: "Build the Android app" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_w1" }, "owner");
    const his = [
      "Should I overwrite the existing keystore?",
      "Should I save the keystore in Google Drive as well?",
      "Should I commit the keystore to the repository?",
      "Should I email the signing key to the agency?",
      "Shall we sign the app and put it on Google Play?",
      "هل نوقّع التطبيق ونطرحه للجميع؟",
      "هل نوقّع التطبيق بمفتاح جديد؟",
      "We need your Apple login to sign the iPhone app. Shall we go on?",
      "What is the password of the keystore?",
    ];
    const ask = (prompt: string, at: number) => ({
      id: `int_${at}`,
      status: "pending",
      payload: {
        kind: "user_question",
        questions: [{ id: "q1", prompt, options: [{ value: "yes", label: "Yes (recommended)" }, { value: "no", label: "No" }] }],
      },
    });
    const { room, resolvedInteractions } = makeRoom({ interactions: [...his, "Should I sign the APK with the keystore of the app?"].map(ask) });
    const res = await autoResolveAutonomousInteractions(room, db, "thr_w1");
    expect(res.resolvedIds).toEqual([`int_${his.length}`]);
    expect(res.remaining.map((r) => r.id)).toEqual(his.map((_, at) => `int_${at}`));
    // Not even the recommended "Yes": the rule goes back, so a question that was misread allows nothing.
    const [reply] = resolvedInteractions as Array<{ resolution: { answers: Record<string, { selected: string[]; freeText?: string }> } }>;
    expect(reply!.resolution.answers.q1!.selected).toEqual([]);
    expect(reply!.resolution.answers.q1!.freeText).toContain(SIGNING_RULE);
    sqlite.close();
  });

  it("self-heals code bugs up to 4 cycles instead of escalating to human on L2 timeout, while escalating genuine human walls", async () => {
    expect(isGenuineHumanWallText("TypeScript error TS2345 in src/index.ts")).toBe(false);
    expect(isGenuineHumanWallText("Requires authorized Mac and physical iPhone")).toBe(true);
    expect(isGenuineHumanWallText("Need 2FA OTP code for Google Play Console")).toBe(true);
    expect(isGenuineHumanWallText("Deploy to staging preview failed with exit 1")).toBe(false);

    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_maj", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_maj",
      autonomyMode: "full_autonomous",
      status: "active",
      gmThreadId: "thr_gm_live",
    });
    const task = db.createTask({ projectId: "proj_maj", title: "Fix parser unit test" });
    const esc = db.createEscalation({
      projectId: "proj_maj",
      taskId: task.id,
      level: "executive_gm",
      obstacleSummary: "Unit test failed: expected 2 received 3",
    });

    // Live GM thread skips timeout completely
    const { room: liveRoom } = makeRoom({ threadStatus: "active" });
    const skipped = await sweepTimedOutEscalations(liveRoom, db, esc.levelEnteredAt + L2_TIMEOUT_MS + 5000);
    expect(skipped.escalatedToHuman).toEqual([]);
    expect(db.getEscalation(esc.id)?.level).toBe("executive_gm");

    // Idle GM thread triggers self-heal (NOT human escalation) across 4 cycles, then parks in backlog
    const { room: idleRoom, published } = makeRoom({ threadStatus: "idle" });
    let now = esc.levelEnteredAt;
    for (let i = 1; i <= MAX_SELF_HEAL_CYCLES; i++) {
      now += L2_TIMEOUT_MS + 1000;
      const s = await sweepTimedOutEscalations(idleRoom, db, now);
      expect(s.escalatedToHuman).toEqual([]);
      expect(db.getEscalation(esc.id)?.level).toBe("executive_gm");
    }
    now += L2_TIMEOUT_MS + 1000;
    const finalSweep = await sweepTimedOutEscalations(idleRoom, db, now);
    expect(finalSweep.escalatedToHuman).toEqual([]);
    expect(db.getEscalation(esc.id)?.level).toBe("resolved");
    expect(db.getTask(task.id)?.stage).toBe("blocked");
    expect(db.getTask(task.id)?.blockedKind).toBe("morning_quarantine");
    expect(published.some((p) => p.channel === "owner-attention")).toBe(false);
    sqlite.close();
  });

  it("injects Full Autonomous Mandate and sends [AUTONOMOUS CONTINUE (n/3)] on premature idle without stopping hidden worker", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_maj", name: "Meridian", kind: "standard" },
      { id: "proj_personal", name: "Personal", kind: "personal" },
    ]);
    db.updateProjectProfile({
      projectId: "proj_maj",
      autonomyMode: "full_autonomous",
      status: "active",
    });

    const { room: gmRoom, spawned: gmSpawned } = makeRoom();
    await ensureExecutiveGmThread(gmRoom, db);
    await ensureProjectGmThread(gmRoom, db, "proj_maj");
    expect(String(gmSpawned[0]?.prompt)).toContain(FULL_AUTONOMOUS_MANDATE);
    expect(String(gmSpawned[1]?.prompt)).toContain(FULL_AUTONOMOUS_MANDATE);

    const task = db.createTask({ projectId: "proj_maj", title: "Refactor router" });
    db.updateTask(
      task.id,
      { stage: "doing", activeThreadId: "thr_hidden_1", threadVisibility: "hidden" },
      "owner",
    );

    const { room: wRoom, sent, stopped } = makeRoom({
      threadOutput: "I updated the first file. هل أكمل باقي الملفات؟",
    });
    for (let i = 1; i <= 3; i++) {
      await handleThreadEvent(wRoom, db, "idle", "thr_hidden_1");
      expect(stopped).toEqual([]);
      expect(String(sent[i - 1]?.input && JSON.stringify(sent[i - 1]?.input))).toContain(
        `[AUTONOMOUS CONTINUE (${i}/3)]`,
      );
    }
    // 4th idle reaches cap and stops cleanly
    await handleThreadEvent(wRoom, db, "idle", "thr_hidden_1");
    expect(stopped).toEqual(["thr_hidden_1"]);
    sqlite.close();
  });

  it("heals Meridian (paused), Atlas (A2.3 pass held + A3.1 owner lane), and Sable (S2.1a code regex) on reload (Decision 2. أ)", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_maj", name: "Meridian", kind: "standard" },
      { id: "proj_ary", name: "Atlas", kind: "standard" },
      { id: "proj_sir", name: "Sable", kind: "standard" },
    ]);

    // Meridian: silently paused with ready backlog task
    db.updateProjectProfile({
      projectId: "proj_maj",
      autonomyMode: "full_autonomous",
      status: "paused",
      pausedByOwner: false,
      autoAdvancePipeline: false,
    });
    const majTask = db.createTask({ projectId: "proj_maj", title: "M8.1 ready task", useSwarm: false });

    // Atlas: A2.3 passed yet stuck in gm_dependency_hold; A3.1 stuck in owner lane needing revision
    db.updateProjectProfile({
      projectId: "proj_ary",
      autonomyMode: "full_autonomous",
      status: "active",
    });
    const a23 = db.createTask({ projectId: "proj_ary", title: "C2.3 · مراجعة الصور المرسلة", riskLevel: "low" });
    db.updateTask(
      a23.id,
      {
        stage: "blocked",
        blockedKind: "gm_dependency_hold",
        blockedReason: "Legacy hold",
        criticVerdict: "pass",
        criticSummary: "All checks passed cleanly.",
      },
      "owner",
    );
    const a31 = db.createTask({ projectId: "proj_ary", title: "A3.1 · تجهيز Android", riskLevel: "high" });
    db.updateTask(
      a31.id,
      {
        stage: "review",
        reviewLane: "owner",
        criticVerdict: "revise",
        criticSummary: "فشل 2 اختبار محلي يحتاج تصحيح.",
      },
      "owner",
    );

    // Sable: S2.1a & S2.1i dependency code regex
    db.updateProjectProfile({
      projectId: "proj_sir",
      autonomyMode: "full_autonomous",
      status: "active",
    });
    const s21a = db.createTask({ projectId: "proj_sir", title: "S2.1a · قاعدة البيانات" });
    const s21i = db.createTask({ projectId: "proj_sir", title: "S2.1i · واجهة التمويل" });
    db.updateTask(
      s21i.id,
      { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Waiting on S2.1a" },
      "owner",
    );

    const { room } = makeRoom();
    const mig = await migrateLegacyDependencyHolds(room, db, "proj_sir", { skipHumanWalls: true });
    expect(mig.migratedCount).toBe(1);
    expect(db.getTask(s21i.id)?.dependsOn).toContain(s21a.id);

    const healed = await healFullAutonomousProjects(room, db, { forceReviews: true });
    expect(healed.unpausedProjectIds).toContain("proj_maj");
    expect(db.getProject("proj_maj")?.status).toBe("active");
    expect(db.getTask(majTask.id)?.stage).toBe("doing");
    expect(healed.approvedHeldTaskIds).toContain(a23.id);
    expect(db.getTask(a23.id)?.stage).toBe("done");
    expect(healed.autoResolvedIds).toContain(a31.id);
    expect(db.getTask(a31.id)?.stage).toBe("doing");

    // Verify goal completion audit respects 15m cooldown and max 2 audits
    db.updateProjectProfile({
      projectId: "proj_ary",
      ultimateGoal: "Ship Atlas cleanly",
    });
    db.updateTask(a31.id, { stage: "done" }, "owner");
    const t0 = Date.now();
    expect((await verifyGoalCompletionOrContinue(room, db, "proj_ary", t0)).audited).toBe(true);
    expect((await verifyGoalCompletionOrContinue(room, db, "proj_ary", t0 + 60_000)).audited).toBe(false);
    expect((await verifyGoalCompletionOrContinue(room, db, "proj_ary", t0 + 16 * 60_000)).audited).toBe(true);
    expect((await verifyGoalCompletionOrContinue(room, db, "proj_ary", t0 + 40 * 60_000)).audited).toBe(false);
    sqlite.close();
  });

  it("blocks status='paused' in hq_set_project_goal and auto-proceeds routine hq_ask_owner_decision in full_autonomous", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "executive-center" });
    await plugin(bb);
    new ExecutiveCenterDb(bb.storage.database()).syncProjects([{ id: "proj_alpha", name: "Alpha", kind: "standard" }]);
    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "full_autonomous",
    });
    await letCount(bb);

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const ctx = {
      threadId: "thr_gm",
      thread: { pluginMetadata: { boardRole: "gm" } },
      projectId: "proj_alpha",
      signal: new AbortController().signal,
    };

    const setGoal = gmCfg.tools.find((t) => t.name === "hq_set_project_goal")!;
    const resPause = await setGoal.execute({ projectId: "proj_alpha", status: "paused" }, ctx);
    const parsedPause = JSON.parse(String(resPause));
    expect(parsedPause.project.status).toBe("active");
    expect(String(parsedPause.warning)).toContain("status='paused'");

    const askDec = gmCfg.tools.find((t) => t.name === "hq_ask_owner_decision")!;
    const resRoutine = await askDec.execute(
      {
        projectId: "proj_alpha",
        prompt: "Which naming convention for new helper file?",
        choices: ["camelCase", "kebab-case"],
        recommendedChoices: ["kebab-case"],
        category: "architecture",
      },
      ctx,
    );
    const parsedRoutine = JSON.parse(String(resRoutine));
    expect(parsedRoutine.autoProceeded).toBe(true);
    expect(parsedRoutine.appliedChoice).toBe("kebab-case");
    expect(parsedRoutine.decision.blocking).toBe(false);

    const resGate = await askDec.execute(
      {
        projectId: "proj_alpha",
        prompt: "Approve live public production release and paid plan billing?",
        choices: ["Approve", "Defer"],
        category: "approval",
      },
      ctx,
    );
    const parsedGate = JSON.parse(String(resGate));
    expect(parsedGate.autoProceeded).toBeUndefined();
    expect(parsedGate.decision.blocking).toBe(true);

    await harness.lifecycle.dispose();
  });

  it("renders what the team may use at night", async () => {
    const project = {
      projectId: "proj_maj",
      name: "Meridian",
      kind: "standard" as const,
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "Ship Meridian",
      status: "active" as const,
      defaultPipelineTemplateId: "pipe_standard",
      autoAdvancePipeline: true,
      gmMode: "auto" as const,
      gmProviderId: null,
      gmModel: null,
      gmReasoningLevel: null,
      gmPermissionMode: null,
      gmThreadId: null,
      autopilotEnabled: true,
      useSwarmByDefault: true,
      designAutopilot: true,
      hasDesignReference: false,
      intakeStatus: "running" as const,
      autonomyMode: "full_autonomous" as const,
      autoApproveMaxRisk: "medium" as const,
      maxConcurrentSwarms: 4,
      maxAutoRevisions: 5,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      verifyCommands: [],
      mergePolicy: "auto_local" as const,
      bestOfTwoEnabled: false,
      autoCompactPct: 75,
      capabilityPolicy: defaultCapabilityPolicyForMode("full_autonomous"),
      budgetPolicy: { dailyTokenLimit: null, softAlertPct: 80, hardPauseOnCap: false },
      scheduledQaIntervalHours: 0,
      lastScheduledQaAt: null,
      hidden: false,
      pinned: false,
      pinOrder: 0,
      updatedAt: Date.now(),
    };

    renderSlot(
      {
        component: () => (
          <TeamMayUse project={project} locale="ar" />
        ),
      },
      {},
      { rpc: { call: vi.fn() } },
    );
    fireEvent.click(within(document.body).getByRole("button", { name: "اختر بنفسك" }));
    for (const name of [/^الأوامر الآمنة دون سؤالك/, /^يصلح أخطاءه بنفسه/, /^ينشر نسخاً للتجربة/]) {
      expect(within(document.body).getByRole("switch", { name }).getAttribute("aria-checked")).toBe("true");
    }
  });

  it("enforces maxConcurrentSwarms strictly across concurrent kickAutoSwarmQueue calls", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_cap", name: "MeridianCap", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_cap",
      autonomyMode: "full_autonomous",
      status: "active",
      maxConcurrentSwarms: 2,
    });
    for (let i = 1; i <= 4; i++) {
      db.createTask({ projectId: "proj_cap", title: `Parallel task ${i}`, useSwarm: false });
    }

    const { room } = makeRoom();
    let seq = 0;
    (room as unknown as { sdk: { threads: { spawn: ReturnType<typeof vi.fn> } } }).sdk.threads.spawn =
      vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        seq += 1;
        return makeThreadResponse({
          id: `thr_cap_${seq}`,
          projectId: "proj_cap",
          environmentId: `env_cap_${seq}`,
          title: `cap ${seq}`,
        });
      });

    const [a, b] = await Promise.all([
      kickAutoSwarmQueue(room, db, "proj_cap"),
      kickAutoSwarmQueue(room, db, "proj_cap"),
    ]);
    const totalStarted = [...new Set([...a, ...b])];
    expect(totalStarted.length).toBeLessThanOrEqual(2);
    const doingCount = db
      .getSnapshot()
      .tasks.filter((t) => t.projectId === "proj_cap" && t.stage === "doing").length;
    expect(doingCount).toBe(2);
    sqlite.close();
  });
});
