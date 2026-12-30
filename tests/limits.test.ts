// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { clearDeviceRequestState } from "../src/server/device-request";
import { goOnWithoutTestDevice } from "../src/server/test-devices";
import { cancelAllEscalationTimers, L2_TIMEOUT_MS, sweepTimedOutEscalations } from "../src/server/escalations";
import { extractAttachmentsFromText, extractHighlightsAndCaveats } from "../src/server/evidence-extractor";
import { recordChangeRequest } from "../src/server/review-rounds";
import { rpcContract } from "../src/server/rpc-contract";
import { whatChanged } from "../src/app/what-changed";
import { BLOCK_ROOM, cutAtWord, wholeEntries } from "../src/shared/cut-text";
import { detectHoldOrIncompleteEvidence } from "../src/shared/governance-policy";
import { AGENT_LIMITS, FIELD_LIMITS, SHOWN } from "../src/shared/field-limits";
import { agentMessageItemSchema } from "../src/shared/model";

const PROJECT = "proj_alpha";
const manager = { boardRole: "project_gm", projectId: PROJECT };
const MORE = "…";

const closing: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  cancelAllEscalationTimers();
  clearDeviceRequestState();
  while (closing.length > 0) await closing.pop()!();
});

/** Words that differ, `length` characters in all: a text cut anywhere else than at its end is noticed. */
const words = (length: number) => {
  let text = "";
  for (let n = 1; text.length < length; n += 1) text += `word${n} `;
  return text.slice(0, length).replace(/ $/, "x");
};
/** One command that ends with what matters. */
const command = (length: number) => `npx vitest run ${"tests/a.test.ts ".repeat(400).slice(0, length - 27)} --bail=1 -t z`.slice(0, length);

/** The whole plugin with one task whose agent is at work in the chat "thr_agent". */
async function startBoard({ unreachable = false, lastAnswer = "", changed = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-limits-"));
  closing.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const sent: string[] = [];
  const prompts: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [] },
      projects: {
        list: async () => [{ id: PROJECT, name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 }],
      },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          prompts.push(String(args.prompt ?? ""));
          return makeThreadResponse({ id: `thr_${prompts.length}`, projectId: PROJECT, environmentId: `env_${prompts.length}` });
        },
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId, projectId: PROJECT, archivedAt: null, deletedAt: null, status: "active" } as never),
        send: async (args: { input: Array<{ text: string }> }) => {
          if (unreachable) throw new Error("This chat is gone.");
          sent.push(args.input[0]?.text ?? "");
          return { ok: true };
        },
        stop: async () => ({ ok: true }),
        update: async () => undefined,
        output: async () => ({ output: lastAnswer }),
      },
      environments: {
        diffFiles: async () => ({
          files: Array.from({ length: changed }, (_, i) => ({ path: `Assets/Rooms/Lobby/Furniture/${words(60)}/chair-${i}.prefab`, additions: 1, deletions: 0, changeKind: "modified" })),
        }),
      },
    } as never,
  });
  await plugin(bb);
  closing.push(() => harness.lifecycle.dispose());
  const rpc = harness.behavior.callRpc;
  const db = new ExecutiveCenterDb(bb.storage.database());
  const { id: taskId } = db.createTask({ projectId: PROJECT, title: "Import the price list" });
  db.updateTask(taskId, { stage: "doing", activeThreadId: "thr_agent" });
  const agent = { boardRole: "worker", projectId: PROJECT, taskId };
  const tool = async (name: string, input: object, metadata: Record<string, string> = agent, raw = false) => {
    const threadId = metadata === agent ? "thr_agent" : "thr_manager";
    const config = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: metadata, thread: { id: threadId } }),
    );
    const answer = await config.tools.find((t) => t.name === name)!.execute(input as never, {
      threadId,
      thread: { pluginMetadata: metadata },
      projectId: PROJECT,
      signal: new AbortController().signal,
    } as never);
    if (typeof answer !== "string") return { refused: JSON.stringify(answer) } as Record<string, any>;
    if (raw) return { refused: "", text: answer } as Record<string, any>;
    // An answer that repeats a long report ends in the middle: what the agent has to know stands at its start.
    const whole = answer.length < 8000 ? answer : `{${answer.match(/^ {2}"(ok|cut)": .*(?=,$)/gm)!.join()}}`;
    return { refused: "", ...JSON.parse(whole) } as Record<string, any>;
  };
  /** What stands in the agent's chat before its first message. */
  const instructions = async () =>
    (await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: agent, thread: { id: "thr_agent" } }),
    )).instructions ?? "";
  /** Everything of the task as the page asks for it, held against the contract. */
  const details = async () => rpcContract.getTaskEvidenceDetails.output.parse(await rpc("getTaskEvidenceDetails", { taskId }));
  /** The AI reviewer looks at the task and passes it. */
  const review = async () => {
    let prompt = "";
    const complete = async (asked: { prompt: string }) => {
      prompt = asked.prompt;
      return { verdict: "pass", confidence: 95, summary: "Looks good.", gaps: [] };
    };
    const decision = await evaluateTaskWithCritic(Object.assign(bb, { experimental_aiServices: { complete } }), db, db.getTask(taskId)!);
    return { ...decision, prompt };
  };
  /** Finished work in a project where the managers decide without the owner. */
  const handedInFor = (approval: { criticVerdict?: "none" | "pass" } = {}) => {
    db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "full_autonomous" });
    db.updateTask(taskId, { stage: "review", activeThreadId: null, ...approval }, "owner");
  };
  /** An AI that takes a request for a wish to unlock a phone, unless `more` stands in what it is shown. */
  const readsRequests = (more: string) => {
    const complete = async ({ prompt }: { prompt: string }) => ({ hisPart: "", onlyTestDevice: !prompt.includes(more) });
    Object.assign(bb, { experimental_aiServices: { complete } });
  };
  /** Its agent is blocked by this, and no manager settles it in time. */
  const nobodySettles = async (note: string) => {
    expect(await tool("hq_worker_progress", { taskId, stage: "blocked", note })).toMatchObject({ ok: true, refused: "" });
    const { id } = db.findOpenEscalationByTask(taskId)!;
    db.updateEscalation(id, { level: "executive_gm", levelEnteredAt: Date.now() });
    await sweepTimedOutEscalations(bb, db, Date.now() + L2_TIMEOUT_MS + 60_000);
    return db.getEscalation(id)!;
  };
  /** Its agent ends the turn without handing in. */
  const endTurn = () =>
    harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_agent", projectId: PROJECT }), lastAssistantText: null } as never);
  return { room: bb, db, rpc, tool, details, instructions, review, handedInFor, readsRequests, nobodySettles, endTurn, taskId, sent, prompts, agent };
}

const FAILURE = "Failed 3 tests of the price import, the work is not tested on iOS, failing tests remain.";
/** `length` characters of which only the last words matter. */
const endingWith = (end: string, length: number) => `${words(length - end.length - 2)}. ${end}`;

describe("a text that somebody decides by", () => {
  it("is kept whole in handed-in work, and only decoration is cut", async () => {
    const { tool, details, review, taskId } = await startBoard();
    const packet = {
      targetFiles: ["src/prices/import.ts"],
      changedFiles: Array.from({ length: 46 }, (_, i) => `src/prices/${i}/${"p".repeat(140)}.ts`),
      acceptanceCriteria: Array.from({ length: 19 }, (_, i) => `${i}: ${words(420)}`),
      verifyCommands: [command(3855), ...Array.from({ length: 16 }, (_, i) => `npm run check:${i}`)],
      commandsRun: Array.from({ length: 28 }, (_, i) => `${i} ${words(3800)}`),
      risks: [words(398)],
      summary: words(2233),
    };
    const input = {
      taskId,
      kind: "report",
      summary: endingWith(FAILURE, 1300),
      forOwner: words(340),
      details: `${words(19_000)} https://example.com/end-of-the-details`,
      attachments: Array.from({ length: 18 }, (_, i) => ({ kind: "link", label: words(190), url: `https://example.com/${i}` })),
      highlights: [endingWith(FAILURE, 399), "Short"],
      caveats: [words(353)],
      handoffPacket: packet,
    };
    const answer = await tool("hq_worker_submit_evidence", input);
    expect(answer).toMatchObject({ ok: true, refused: "" });
    expect(answer.cut).toBe(
      "Saved, but cut: forOwner to 300 characters, attachments to the first 16 of 18, attachments[].label to 180 characters. " +
        "Do not send it again.",
    );

    const { evidence, task } = await details();
    const saved = evidence.find((e) => e.kind === "report")!;
    expect(saved.summary).toBe(input.summary);
    expect(saved.details).toBe(input.details);
    expect(saved.caveats).toContain(input.caveats[0]);
    expect(saved.highlights).toEqual(expect.arrayContaining(input.highlights));
    expect((await review()).prompt).toContain(input.highlights[0]);
    expect(task!.handoffPackets.at(-1)).toMatchObject(packet);

    // Of a call that fits, nothing is said.
    const short = await tool("hq_worker_submit_evidence", { taskId, summary: words(902), details: "Done." });
    expect(short.ok).toBe(true);
    expect(short).not.toHaveProperty("cut");
  });

  it("a guessed field is answered with all fields of the tool, so that one guess is enough", async () => {
    const { tool, taskId } = await startBoard();
    const fields = "The fields of hq_worker_progress: { taskId: string,";
    for (const guess of [{ taskId, summary: "Half of it is done" }, { note: "Half of it is done" }, { taskId, progressPct: "half" }]) {
      expect((await tool("hq_worker_progress", guess)).refused, JSON.stringify(guess)).toContain(fields);
    }
    const refused = (await tool("hq_worker_submit_evidence", { taskId, foo: 1 })).refused.replaceAll('\\"', '"');
    expect(refused).toContain('Unrecognized key: "foo"');
    expect(refused).toContain('attachments?: { id?: string, kind: "image" | "video"');
    expect(refused).toContain("caveats?: string[], handoffPacket?: { targetFiles?: string[]");
    expect((await tool("hq_worker_submit_evidence", { taskId, summary: "Done", handoffPacket: { zz: 1 } })).refused).toContain("The fields of");
    // With the right names there is nothing to list.
    expect((await tool("hq_worker_submit_evidence", { taskId, summary: words(AGENT_LIMITS.reportSummary + 1) })).refused).not.toContain("The fields of");
    expect((await tool("hq_worker_submit_evidence", { taskId: "task_nobody", summary: "Done" })).refused).not.toContain("The fields of");
  });

  it("is refused beyond its limit, and the answer names that field only", async () => {
    const { db, tool, details, taskId } = await startBoard();
    const hand = (input: object) => tool("hq_worker_submit_evidence", { taskId, summary: words(1200), forOwner: words(340), ...input });
    for (const packet of [
      { verifyCommands: [command(AGENT_LIMITS.handoffCommand + 1)] },
      { verifyCommands: Array.from({ length: AGENT_LIMITS.handoffCommands + 1 }, () => "npm test") },
      { commandsRun: [command(AGENT_LIMITS.handoffCommand + 1)] },
      { changedFiles: ["p".repeat(301)] },
      { changedFiles: Array.from({ length: AGENT_LIMITS.handoffFiles + 1 }, (_, i) => `${i}.ts`) },
      { acceptanceCriteria: [words(AGENT_LIMITS.handoffCriterion + 1)] },
      { risks: [words(AGENT_LIMITS.caveat + 1)] },
      { summary: words(AGENT_LIMITS.handoffSummary + 1) },
    ]) {
      const { refused } = await hand({ handoffPacket: packet });
      expect(refused).toContain(`Invalid parameters. handoffPacket.${Object.keys(packet)[0]}`);
      expect(refused).not.toContain(";");
    }
    expect((await hand({ summary: words(AGENT_LIMITS.reportSummary + 1) })).refused).toContain("Invalid parameters. summary: Too big");
    expect((await hand({ details: words(AGENT_LIMITS.reportDetails + 1) })).refused).toContain("Invalid parameters. details: Too big");
    expect((await hand({ caveats: [words(AGENT_LIMITS.caveat + 1)] })).refused).toContain("Invalid parameters. caveats.0: Too big");
    expect((await hand({ highlights: [words(AGENT_LIMITS.highlight + 1)] })).refused).toContain("Invalid parameters. highlights.0: Too big");
    const attachments = [{ kind: "file", label: "Log", path: `C:/${"p".repeat(800)}` }];
    expect((await hand({ attachments })).refused).toContain("Invalid parameters. attachments.0.path");
    expect((await details()).evidence).toEqual([]);

    const prompt = words(AGENT_LIMITS.obstacle + 1);
    expect((await tool("hq_worker_request_help", { taskId, prompt, choices: ["Wait"] })).refused).toContain("prompt: Too big");
    expect((await tool("hq_worker_progress", { taskId, stage: "blocked", note: prompt })).refused).toContain("note: Too big");
    expect(db.findOpenEscalationByTask(taskId)).toBeNull();
  });

  it("does not vanish in a field that the packet does not have", async () => {
    const { tool, details, taskId } = await startBoard();
    const handoffPacket = {
      criteriaResults: [{ criterion: "The import works", passed: false, proof: "" }],
      caveats: ["Not tested on a phone"],
      blockers: ["The price list is missing"],
    };
    const { refused } = await tool("hq_worker_submit_evidence", { taskId, summary: "Built it.", handoffPacket });
    for (const key of Object.keys(handoffPacket)) expect(refused).toContain(key);
    expect(refused).toMatch(/what is open, failed or not checked belongs into caveats.*handoffPacket\.risks/);
    expect((await details()).evidence).toEqual([]);
  });

  it.each([
    ["alone", {}, [FAILURE]],
    ["with details", { details: `${words(1500)}. The export is untested.` }, [FAILURE, "The export is untested."]],
  ])("reaches the approval gate, the notes and the reviewer up to its last word, %s", async (_, more, caveats) => {
    const { db, tool, details, review, handedInFor, taskId } = await startBoard();
    await tool("hq_worker_submit_evidence", { taskId, summary: endingWith(FAILURE, 1100), ...more });
    const [report] = (await details()).evidence;
    expect(report!.caveats).toEqual(caveats);

    handedInFor();
    const approval = { taskId, action: "approve_technical", auditNote: "Checked." };
    expect((await tool("hq_gm_review_task", approval, manager)).refused).toContain("HOLD_OR_INCOMPLETE_BLOCKED");
    expect(db.getTask(taskId)?.stage).toBe("review");
    expect((await review()).prompt).toContain(FAILURE);
  });

  const REST = "The prices are read from the old file and written to the new one, each with its date and the name of the shop. ".repeat(3);
  it.each([
    ["beside a warning", { details: `Warning: the import is slow on old computers. Failed 3 tests of 45 in the price list. ${REST}` }, "Failed 3 tests"],
    ["beside a warning, in Arabic", { details: `تحذير: الاستيراد بطيء على الأجهزة القديمة. فشل 3 اختبارات من 45 في قائمة الأسعار. ${REST}` }, "فشل 3 اختبارات"],
    ["in bold letters", { details: `Warning: the import is slow. The run failed **3** tests of 45. ${REST}` }, "failed 3 tests"],
    ["after a point that ends no sentence", { details: `Not tested on iOS e.g. failed 3 tests on the old phone. ${REST}` }, "failed 3 tests"],
    ["in a list with semicolons", { details: `Blocked: the shop answers 500; failed 3 tests; the rest is fine. ${REST}` }, "failed 3 tests"],
    ["far away from the warning, without any point", { details: `warning ${words(1500)} failed 3 tests ${words(1500)}` }, "failed 3 tests"],
    ["behind the notes of the agent", {
      summary: "Built, not tested on iOS.\nwarning: slow",
      caveats: ["No Arabic texts", "No dark colours", "No sound", "No tablet"],
      details: "warning: failed 3 tests",
    }, "failed 3 tests"],
    ["in a line of its own without a word of warning", { details: "The import works.\nFailed 3 tests of the price list." }, "Failed 3 tests"],
    ["in a line that names a file", { details: "- The import works.\n1. **Failed 3 tests in price.test.ts.**" }, "Failed 3 tests in price.test.ts"],
    ["at the start of an Arabic line", { details: "- The import works.\n- فشل اختبار الدخول بعد التعديل." }, "فشل اختبار الدخول"],
    ["in a point of a list", { details: "- The import works with all prices.\n- العمل غير جاهز بعد." }, "العمل غير جاهز بعد"],
    ["in the only line there is", { details: `Built the import for the price list. The run failed 3 tests of 45. ${REST}` }, "failed 3 tests"],
    ["behind a hundred warnings", { details: `${Array.from({ length: 100 }, (_, i) => `warning: file ${i} is large`).join("\n")}\nwarning: failed 3 tests` }, "failed 3 tests"],
  ])("holds an approval when it names a failure %s", async (_, report, failure) => {
    const { db, tool, details, handedInFor, taskId } = await startBoard();
    expect(await tool("hq_worker_submit_evidence", { taskId, summary: "Built it.", ...report })).toMatchObject({ ok: true, refused: "" });
    const [saved] = (await details()).evidence;
    expect(saved!.caveats[0]).toContain(failure);
    expect(saved!.caveats.length).toBeLessThanOrEqual(AGENT_LIMITS.caveats);
    handedInFor();
    const approval = { taskId, action: "approve_technical", auditNote: "Checked." };
    expect((await tool("hq_gm_review_task", approval, manager)).refused).toContain("HOLD_OR_INCOMPLETE_BLOCKED");
    expect(db.getTask(taskId)?.stage).toBe("review");
  });

  // Most reports tell of the run that failed before the repair, or say that nothing failed.
  it.each([
    ["- Fixed the 3 failing tests."],
    ["- No missing evidence."],
    ["- أُصلح فشل اختبار الدخول."],
    ["- لم يفشل اختبار واحد."],
    ["- كان غير جاهز وأصبح جاهزاً."],
    ["- Failed 3 tests at first, all pass now."],
    ["- Failed 3 tests. All pass now."],
    ["The first run failed 3 tests of the price list; after the change all 45 pass."],
    ["- فشل اختبارا قائمة الأسعار قبل التعديل ثم نجحا مع كل الاختبارات الأخرى وعددها 45."],
  ])("holds nothing for a failure that its line tells as a story: %s", async (line) => {
    const { db, tool, handedInFor, taskId } = await startBoard();
    await tool("hq_worker_submit_evidence", { taskId, summary: "Built it.", details: `- The import works with all prices.\n${line}` });
    handedInFor();
    expect((await tool("hq_gm_review_task", { taskId, action: "approve_technical", auditNote: "Checked." }, manager)).refused).not.toContain("HOLD");
    expect(db.getTask(taskId)?.stage).toBe("done");
  });

  it.each([
    [FAILURE],
    ["فشل 3 اختبارات من قائمة الأسعار، والعمل غير مكتمل."],
  ])("is found at the end of a last answer that was never handed in: %s", async (failure) => {
    const { details, review, endTurn } = await startBoard({ lastAnswer: endingWith(failure, AGENT_LIMITS.reportDetails + 1000) });
    await endTurn();
    const [report] = (await details()).evidence;
    expect(report!.caveats[0]).toBe(failure);
    expect((await review()).prompt).toContain(failure);
  });

  it.each([
    ["Nothing is blocked and there are no failing tests.", false],
    ["It ran twice with zero failing tests, failed 0.", false],
    ["فشل 0 من 40 اختباراً.", false],
    ["10 failing tests remain.", true],
    ["Failed 20 of 40.", true],
    ["فشل 10 اختبارات.", true],
  ])("is no failure when it says that none is left: %s", (said, holds) => {
    expect(detectHoldOrIncompleteEvidence({ caveats: [said] }).isHold).toBe(holds);
  });

  it("is shown to the owner as short as before", async () => {
    const { rpc, tool, details, taskId } = await startBoard();
    const summary = `The price list is imported now. ${"It shows each price with its date. ".repeat(60)}The end.`;
    await tool("hq_worker_submit_evidence", { taskId, summary });
    const { evidence } = await details();
    expect(evidence[0]!.summary).toBe(summary);
    const shown = (await rpc("getTaskApprovalPackage", { taskId })) as { package: { summary: string } };
    expect(shown.package.summary).toBe(cutAtWord(summary, SHOWN.summary));
    const told = whatChanged({ title: "", criticSummary: "" }, evidence, false).join(" ");
    expect(told.startsWith("The price list is imported now.")).toBe(true);
    expect(told.length).toBeLessThanOrEqual(SHOWN.summary);
  });
});

describe("the AI reviewer", () => {
  it("reads everything that the packet, the reports and the subtasks may hold, what is open first", async () => {
    const { db, tool, review, taskId } = await startBoard();
    const titles = Array.from({ length: 17 }, (_, i) => `Subtask ${i}: ${words(900)}`);
    for (const title of titles) db.createSubtask({ taskId, title });
    const order = endingWith("The old list has to go.", 1900);
    recordChangeRequest(db, taskId, "gm", { summary: order, details: order });
    const criteria = [...Array.from({ length: 39 }, (_, i) => `${i}: ${words(990)}`), "NOT MET: the login fails"];
    const caveats = [words(700), words(701), words(702), "The login does not work: 2 failing tests", words(703), words(704)];
    const summary = `All of the prices are here. ${words(870)}`;
    const highlights = Array.from({ length: 8 }, (_, i) => `${i} ${words(300)}`);
    const risks = ["The old price list may be lost"];
    const answer = await tool("hq_worker_submit_evidence", {
      taskId, summary, caveats, highlights,
      details: endingWith("The end of the details.", 7900),
      handoffPacket: { acceptanceCriteria: criteria, risks, summary: "Half of the import is missing." },
    });
    expect(answer.refused).toBe("");

    const { prompt, unproven } = await review();
    for (const text of [...titles, ...criteria, ...caveats, ...highlights, ...risks, order, summary, "The end of the details.", "Half of the import is missing."]) {
      expect(prompt).toContain(text);
    }
    expect(prompt.indexOf(caveats[3]!)).toBeLessThan(prompt.indexOf(summary));
    expect(prompt).not.toContain("MISSING:");
    expect(unproven).toBeUndefined();
  });

  it("reads to its end what a review was asked for", async () => {
    const { db, review, taskId } = await startBoard();
    const description = endingWith("Report only, change nothing.", 3900);
    db.updateTask(taskId, { title: "Review the home page", description }, "owner");
    db.addEvidence({ taskId, summary: "Looked at it." });
    expect((await review()).prompt).toContain(description);
  });

  it("is told what had no room, and its pass is not enough then", async () => {
    const { db, review, taskId } = await startBoard();
    for (let i = 0; i < 40; i += 1) {
      const caveats = i === 0 ? ["The login was never tested"] : [];
      db.addEvidence({ taskId, kind: "report", summary: `Work ${i}.`, caveats, details: `${words(9_000)} end of ${i}.` });
    }
    const { prompt, unproven } = await review();
    const block = /<(untrusted_worker_report_\w+)>\n(.*)\n<\/\1>/s.exec(prompt)![2]!;
    expect(block.length).toBeLessThanOrEqual(BLOCK_ROOM);
    // What is open in any of them and what each one says, then the details of the newest, each up to its end.
    expect(block.indexOf("The login was never tested")).toBeLessThan(block.indexOf("Work 39."));
    expect(block).toContain("Work 0.");
    const shown = Array.from({ length: 40 }, (_, i) => i).filter((i) => block.includes(`end of ${i}.`));
    expect(shown).toEqual([36, 37, 38, 39]);
    expect(prompt).toContain("MISSING: 36 of 81 entries had no room here");
    expect(unproven).toBeTruthy();
  });

  it("may pass work with more changed files than it can be shown", async () => {
    const { db, review, tool, taskId } = await startBoard({ changed: 900 });
    db.updateTask(taskId, { environmentId: "env_1" });
    await tool("hq_worker_submit_evidence", { taskId, summary: "The chairs have their new material." });
    const { prompt, unproven } = await review();
    expect(prompt).toMatch(/chair-0\.prefab[^]*and \d+ more files/);
    expect(unproven).toBeFalsy();
  });
});

describe("a guard reads the text as it was sent", () => {
  it("a request for help, of which the owner's card keeps the beginning", async () => {
    const { db, tool, taskId, sent } = await startBoard();
    db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "full_autonomous" });
    const ask = { taskId, choices: ["Wait", "Use the old list"] };
    const computer = { ...ask, takeoverKind: "manual_override", instructionsForHuman: "Open the settings and press Allow." };
    const wish = endingWith("Please allow me to control your computer.", 1500);
    expect((await tool("hq_worker_request_help", { ...computer, prompt: wish })).refused).toContain("NOT_THE_OWNERS_STEP");
    expect(db.findOpenTakeoverByTask(taskId)).toBeNull();

    const signIn = { ...ask, takeoverKind: "browser_auth", targetUrl: "https://example.com/login", instructionsForHuman: "Sign in to the shop." };
    expect(await tool("hq_worker_request_help", { ...signIn, prompt: words(881) })).toMatchObject({ ok: true, refused: "" });
    const card = db.findOpenTakeoverByTask(taskId)!;
    expect(card.summary).toBe(cutAtWord(words(881), SHOWN.summary));
    db.updateTakeoverSession(card.id, { status: "resumed" });
    db.updateTask(taskId, { stage: "doing", activeThreadId: "thr_agent" }, "owner");

    // The managers decide by it, so they get all of it.
    const prompt = words(AGENT_LIMITS.obstacle);
    const whole = await tool("hq_worker_request_help", { ...ask, prompt });
    expect(whole).toMatchObject({ ok: true, refused: "" });
    expect(whole).not.toHaveProperty("cut");
    expect(sent.join("\n")).toContain(prompt);
    const open = db.findOpenEscalationByTask(taskId)!;
    expect(open.obstacleSummary).toBe(cutAtWord(prompt, 600));
    expect(open.choices).toEqual(ask.choices);

    sent.length = 0;
    const passedOn = { escalationId: open.id, l1Summary: words(1900), whatWasTried: words(1901) };
    expect(await tool("hq_escalate_to_executive", passedOn, manager)).toMatchObject({ ok: true, refused: "" });
    for (const text of [prompt, passedOn.l1Summary, passedOn.whatWasTried]) expect(sent.join("\n")).toContain(text);
  });

  const PHONE = "The phone is locked. Please unlock your phone and connect it to the computer.";
  it.each([
    ["buy the paid plan of the map service for 49 dollars a month", `And we need to buy the paid plan of the map service for 49 dollars a month.`],
    ["49 دولاراً", "ويجب أن نشتري الباقة المدفوعة لخدمة الخرائط بمبلغ 49 دولاراً في الشهر."],
  ])("an obstacle that begins with a phone and ends with a payment: %s", async (payment, sentence) => {
    for (const length of [560, 1500, 3900]) {
      const { nobodySettles, readsRequests } = await startBoard();
      readsRequests(payment);
      const note = `${PHONE} ${endingWith(sentence, length - PHONE.length - 1)}`;
      const asked = await nobodySettles(note);
      expect(asked).toMatchObject({ level: "human", ownerGate: "financial_spend", rawDetails: note });
      // His card stays as short as it was.
      expect(asked.obstacleSummary.length).toBeLessThanOrEqual(600);
    }
  });

  it("an obstacle with a payment, in whose log words about the computer stand", async () => {
    const log = `The tool computer-use is off in this chat. ${words(300)} permission denied for the cache folder.`;
    for (const length of [200, 1500]) {
      const { db, nobodySettles } = await startBoard();
      db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "full_autonomous" });
      const asked = await nobodySettles(`We need to buy the paid plan of the map service for 49 dollars a month. ${words(length)} ${log}`);
      expect(asked).toMatchObject({ level: "human", ownerGate: "financial_spend" });
    }
  });

  it("an obstacle that ends with a wish to use his computer", async () => {
    for (const length of [560, 700, 3900]) {
      const { db, nobodySettles, taskId } = await startBoard();
      db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "full_autonomous" });
      const asked = await nobodySettles(endingWith("أرجو أن تسمح لي بالتحكم في جهازك.", length));
      expect(asked.level).toBe("resolved");
      expect(db.getTask(taskId)?.stage).not.toBe("blocked");
    }
  });

  it("a request about a phone that ends with a code", async () => {
    const { room, db, tool, taskId, readsRequests } = await startBoard();
    const code = "And send me the code that comes by SMS.";
    readsRequests(code);
    const prompt = `${PHONE} ${endingWith(code, 3900 - PHONE.length)}`;
    const step = { taskId, choices: ["Later"], takeoverKind: "manual_override", instructionsForHuman: "Unlock the phone and connect it.", prompt };
    const answer = await tool("hq_worker_request_help", step);
    expect(answer).toMatchObject({ ok: true, refused: "", message: expect.stringContaining("only the beginning of your prompt") });
    // The regular check reads what the card has kept, and there the code is missing.
    for (const minutes of [0, 40]) await goOnWithoutTestDevice(room, db, Date.now() + minutes * 60_000);
    expect(db.findOpenTakeoverByTask(taskId)).toBeTruthy();
  });

  it("the reason why a task has to wait", async () => {
    const { db, tool, handedInFor, taskId } = await startBoard();
    handedInFor();
    const wait = { taskId, action: "defer_waiting", auditNote: words(1700), recheckInMinutes: 60 };
    const forOwner = endingWith("It waits for the owner's approval of the payment.", 571);
    expect((await tool("hq_gm_review_task", { ...wait, waitReason: forOwner }, manager)).refused).toContain("WAITS_FOR_OWNER");
    expect(db.getTask(taskId)?.stage).toBe("review");
    const { waitReason: _, ...byNote } = { ...wait, waitReason: "", auditNote: forOwner };
    expect((await tool("hq_gm_review_task", byNote, manager)).refused).toContain("WAITS_FOR_OWNER");
    const fits = await tool("hq_gm_review_task", { ...wait, waitReason: words(560) }, manager);
    expect(fits.refused).toBe("");
    expect(fits).not.toHaveProperty("cut");
  });
});

describe("what only stands in a list", () => {
  it("is cut: a progress note, and the reason of a new plan", async () => {
    const { db, tool, taskId } = await startBoard();
    const note = words(1242);
    const answer = await tool("hq_worker_progress", { taskId, progressPct: 40, note });
    expect(answer).toMatchObject({ ok: true, cut: "Saved, but cut: note to 240 characters. Do not send it again." });
    expect(db.getSnapshot().activity.find((a) => a.kind === "worker_progress")?.summary).toBe(cutAtWord(note, 240));

    const targetOutcome = words(2063);
    const plan = await tool("hq_replan_project_scope", {
      projectId: PROJECT,
      reason: words(620),
      addTasks: [{ title: "Show the prices", targetOutcome, subtasks: [words(503)] }],
      updateTasks: [{ taskId, targetOutcome, addSubtasks: [words(484)] }],
    }, manager);
    expect(plan).toMatchObject({ ok: true, cut: "Saved, but cut: reason to 500 characters. Do not send it again." });
    const added = db.getTask(plan.addedTaskIds[0])!;
    expect(added.targetOutcome).toBe(targetOutcome);
    expect(db.getTask(taskId)?.targetOutcome).toBe(targetOutcome);
    expect(db.listSubtasksForTask(added.id).map((s) => s.title)).toContain(words(503));
    expect(db.listSubtasksForTask(taskId).map((s) => s.title)).toContain(words(484));

    // Of an obstacle the manager gets all.
    expect(await tool("hq_worker_progress", { taskId, stage: "blocked", note })).toMatchObject({ ok: true, refused: "" });
    expect(db.findOpenEscalationByTask(taskId)!.rawDetails).toBe(note);
  });
});

describe("the managers", () => {
  it("get a subtask, the goal of a task and the note of a review whole or not at all", async () => {
    const { db, tool, details, handedInFor, taskId, sent } = await startBoard();
    expect((await tool("hq_manage_subtasks", { action: "add", taskId, title: words(379) }, manager)).refused).toBe("");
    expect((await tool("hq_manage_subtasks", { action: "add", taskId, title: words(1001) }, manager)).refused).toContain("title: Too big");
    expect(db.listSubtasksForTask(taskId).map((s) => s.title)).toEqual([words(379)]);
    const goal = { projectId: PROJECT, reason: "Smaller steps", updateTasks: [{ taskId, targetOutcome: words(FIELD_LIMITS.taskTarget + 1) }] };
    expect((await tool("hq_replan_project_scope", goal, manager)).refused).toContain("updateTasks.0.targetOutcome: Too big");

    handedInFor();
    const order = { taskId, action: "request_revision", auditNote: words(AGENT_LIMITS.auditNote + 1), revisionGuidance: "Add the prices." };
    expect((await tool("hq_gm_review_task", order, manager)).refused).toContain("auditNote: Too big");
    expect(db.getTask(taskId)?.stage).toBe("review");

    db.updateTask(taskId, { riskLevel: "high" }, "owner");
    const auditNote = words(1900);
    expect(await tool("hq_gm_review_task", { taskId, action: "approve_technical", auditNote }, manager)).toMatchObject({ promotedTo: "executive_review" });
    expect((await details()).task!.approvalAuditNote).toBe(auditNote);
    // The Executive GM decides by it.
    expect(sent.join("\n")).toContain(auditNote);
  });

  it("see in a short look at a report first what is open", async () => {
    const { db, tool, handedInFor, taskId, sent } = await startBoard();
    const caveats = [words(400), words(401), words(402), "The login does not work"];
    await tool("hq_worker_submit_evidence", { taskId, summary: words(3000), details: words(3000), caveats });
    handedInFor({ criticVerdict: "pass" });
    db.updateTask(taskId, { riskLevel: "high" }, "owner");
    expect((await tool("hq_gm_review_task", { taskId, action: "approve_technical", auditNote: "Good." }, manager)).refused).toBe("");
    expect(sent.join("\n")).toContain("The login does not work");
    expect(sent.join("\n")).toContain(cutAtWord(words(3000), SHOWN.summary));
    expect(sent.join("\n")).not.toContain(words(1000));
  });

  it("are told when not all of it had room, and see a failure in the oldest report before the rest", async () => {
    const { db, tool, handedInFor, taskId, sent } = await startBoard();
    for (let i = 0; i < 4; i += 1) {
      const caveats = Array.from({ length: 6 }, (_, n) => (i + n === 0 ? FAILURE : `${i}.${n} ${words(990)}`));
      db.addEvidence({ taskId, kind: "report", summary: `Work ${i}.`, caveats });
    }
    handedInFor({ criticVerdict: "pass" });
    db.updateTask(taskId, { riskLevel: "high" }, "owner");
    sent.length = 0;
    expect((await tool("hq_gm_review_task", { taskId, action: "approve_technical", auditNote: "Good." }, manager)).refused).toBe("");
    const message = sent.find((text) => text.includes(FAILURE))!;
    expect(message.indexOf(FAILURE)).toBeLessThan(message.indexOf("word1 "));
    expect(message).toMatch(/MISSING: \d+ of 24 entries had no room here/);
    expect(message.length).toBeLessThan(16_000);
  });
});

describe("a message to another agent", () => {
  it("is delivered whole, and the manager's look at the team shows it in short", async () => {
    const { db, tool, taskId, sent, agent } = await startBoard();
    const body = words(1868);
    const answer = await tool("hq_message_agent", { projectId: PROJECT, toSeatId: "seat_gm", body, taskId }, agent);
    expect(answer.refused).toBe("");
    const [message] = db.listAgentMessages({ projectId: PROJECT, limit: 5 });
    expect(agentMessageItemSchema.parse(message).body).toBe(body);
    expect(sent.join("\n")).toContain(body);
    const team = await tool("hq_team_status", { projectId: PROJECT }, manager);
    expect(team.recentMessages?.[0]?.body).toBe(cutAtWord(body, SHOWN.message));
    expect(team).not.toHaveProperty("neverReachedYou");
    expect((await tool("hq_message_agent", { projectId: PROJECT, toSeatId: "seat_gm", body: words(4001) })).refused).toContain("body: Too big");
  });

  it("that did not arrive is shown whole to the one it was for", async () => {
    const { db, tool, taskId, agent } = await startBoard({ unreachable: true });
    const body = endingWith("LAST ORDER: do not touch the prices", 3900);
    const answer = await tool("hq_message_agent", { projectId: PROJECT, toSeatId: "seat_gm", body, taskId }, agent, true);
    expect(answer.text).toContain('"deliveredThreadIds": []');
    expect(db.listAgentMessages({ projectId: PROJECT, limit: 1 })[0]).toMatchObject({ body, toThreadId: null });
    // The look at the team ends after 12000 characters, so it stands before the long lists.
    for (let i = 0; i < 12; i += 1) db.createTask({ projectId: PROJECT, title: words(190), ownedPaths: [words(190)] });
    const config = await tool("hq_team_status", { projectId: PROJECT }, manager, true);
    expect(config.text).toContain("LAST ORDER: do not touch the prices");
    const other = await tool("hq_team_status", { projectId: PROJECT }, { ...agent, seatId: "seat_builder" }, true);
    expect(other.text).not.toContain("LAST ORDER");
    // Nor does it end in the chat, whatever else is told there.
    for (let i = 0; i < 3; i += 1) {
      await tool("hq_message_agent", { projectId: PROJECT, toSeatId: "seat_gm", body: endingWith(`ORDER ${i}: stop`, 3800 + i), taskId }, manager, true);
    }
    const chat = await tool("hq_read_agent_chat", { projectId: PROJECT, includeGm: true, maxChars: 4000 }, manager, true);
    for (const order of ["LAST ORDER: do not touch the prices", "ORDER 0: stop", "ORDER 2: stop"]) expect(chat.text).toContain(order);
  });
});

describe("the next agent", () => {
  it("gets every criterion, command and risk of the packet before it", async () => {
    const { db, rpc, tool, instructions, taskId, prompts } = await startBoard();
    const handoffPacket = {
      targetFiles: Array.from({ length: 100 }, (_, i) => `src/${"p".repeat(200)}/${i}.ts`),
      acceptanceCriteria: Array.from({ length: 19 }, (_, i) => `${i}: ${words(300)}`),
      verifyCommands: ["npm run check", ...Array.from({ length: 16 }, (_, i) => `${command(500)} ${i}`)],
      risks: ["The old price list may be lost"],
      summary: words(4000),
    };
    expect((await tool("hq_worker_submit_evidence", { taskId, summary: "Planned it.", handoffPacket })).refused).toBe("");
    // What stands in every chat stays short.
    const inShort = /^Prior handoff .*$/m.exec(await instructions())![0];
    expect(inShort.length).toBeLessThanOrEqual(420);
    expect(inShort).toMatch(/ \| verify=npm run check$/);

    db.updateTask(taskId, { stage: "backlog", activeThreadId: null }, "owner");
    prompts.length = 0;
    await rpc("dispatchTask", { taskId, force: true });
    const block = prompts.join("\n").split("## Prior Step Handoff")[1]!;
    for (const text of Object.values(handoffPacket).flat()) expect(block).toContain(text);
    expect(block).not.toContain("had no room");
  });

  it("is told what had no room, and gets the risks and all criteria before the files", async () => {
    const { db, rpc, tool, taskId, prompts } = await startBoard();
    const handoffPacket = {
      targetFiles: Array.from({ length: 100 }, (_, i) => `src/${"p".repeat(280)}/${i}.ts`),
      acceptanceCriteria: Array.from({ length: 36 }, (_, i) => `${i}: ${words(990)}`),
      verifyCommands: Array.from({ length: 40 }, (_, i) => `${command(3900)} ${i}`),
      risks: ["The old price list may be lost"],
      summary: words(1500),
    };
    expect((await tool("hq_worker_submit_evidence", { taskId, summary: "Planned it.", handoffPacket })).refused).toBe("");
    db.updateTask(taskId, { stage: "backlog", activeThreadId: null }, "owner");
    prompts.length = 0;
    await rpc("dispatchTask", { taskId, force: true });
    const [block, rest] = prompts.join("\n").split("## Prior Step Handoff")[1]!.split(/\nMISSING: /);
    expect(block!.length).toBeLessThanOrEqual(BLOCK_ROOM + 100);
    for (const text of [...handoffPacket.risks, handoffPacket.summary, ...handoffPacket.acceptanceCriteria]) expect(block).toContain(text);
    expect(rest).toMatch(/^\d+ of 178 entries had no room here/);
  });
});

describe("the search for files and notes", () => {
  const LONGEST = AGENT_LIMITS.reportSummary + AGENT_LIMITS.reportDetails;
  const filled = (part: string | ((i: number) => string), length = LONGEST) => {
    let text = "";
    for (let i = 0; text.length < length; i += 1) text += typeof part === "string" ? part : part(i);
    return text.slice(0, length);
  };
  /** Milliseconds of the processor, which other programs of this computer do not change. */
  const busy = (run: () => unknown) => {
    const before = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(before);
    return (user + system) / 1000;
  };

  it("holds up nobody, whatever a report looks like", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cc-search-"));
    closing.push(() => fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const slow: string[] = [];
    for (const [name, part] of Object.entries({
      brackets: "[", pictures: "![", "open links": "[a](", "open links with a sign": "[a](<", "links to nothing": "[a](b",
      drives: "C:/", folders: "/tmp/", dots: ".", spaces: " ", slashes: "a/", "one word": "a", "half a sentence": "not ",
      "many warnings": (i: number) => `warning ${i}. `, "many lines": (i: number) => `warning ${i}\n`,
      "many files": (i: number) => `a/b/${i}.png `, "many folders": (i: number) => `f${i}/g/h/ ${i}.png `,
    })) {
      // The page of a task reads its last 6 reports together.
      const text = filled(part, 6 * LONGEST);
      const files = busy(() => extractAttachmentsFromText(text, { projectRoot, worktreeRoot: projectRoot }));
      const notes = busy(() => extractHighlightsAndCaveats(text));
      if (files > 300 || notes > 300) slow.push(`${name}: files ${Math.round(files)} ms, notes ${Math.round(notes)} ms`);
    }
    expect(slow).toEqual([]);
  });

  it("still finds what a report names", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cc-search-"));
    closing.push(() => fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    fs.mkdirSync(path.join(projectRoot, "out"));
    for (const file of ["start.png", "shot one.png", "app.log"]) fs.writeFileSync(path.join(projectRoot, "out", file), "x");
    const text = [
      `![Start](out/start.png) and [the picture](<${projectRoot.replaceAll("\\", "/")}/out/shot one.png>)`,
      "[Site](https://example.com/a?b=1). The log is in out/app.log.",
    ].join("\n");
    expect(extractAttachmentsFromText(text, { projectRoot }).map((a) => a.label)).toEqual(["Start", "the picture", "Site", "app.log"]);
  });
});

describe("a text that is cut", () => {
  it("keeps no half of a secret and no half of the sign that stands for one", async () => {
    const { db, tool, taskId } = await startBoard();
    const secret = `ghp_${"aB3dE6gH9k".repeat(4).slice(0, 36)}`;
    for (let lead = 195; lead <= 245; lead += 5) {
      await tool("hq_worker_progress", { taskId, note: `${words(lead)} key=${secret} ${words(200)}` });
    }
    const notes = db.getSnapshot().activity.filter((a) => a.kind === "worker_progress").map((a) => a.summary);
    expect(notes).toHaveLength(11);
    for (const note of notes) {
      expect(note.length).toBeLessThanOrEqual(240);
      expect(note).not.toMatch(/ghp_|aB3d|\[(?!REDACTED\w*\])/);
    }
  });

  it("ends at a word, and a list keeps whole entries", () => {
    expect(cutAtWord("  one two  ", 7)).toBe("one two");
    expect(cutAtWord("one two three", 9)).toBe(`one two${MORE}`);
    expect(cutAtWord("one two, three", 10)).toBe(`one two${MORE}`);
    expect(cutAtWord("x".repeat(20), 10)).toBe(`${"x".repeat(9)}${MORE}`);
    expect(cutAtWord(`${"x".repeat(8)}😀😀😀`, 10)).toBe(`${"x".repeat(8)}${MORE}`);
    const family = "👨\u200d👩\u200d👧";
    for (let most = 10; most < 20; most += 1) expect(cutAtWord(`xx${family.repeat(4)}`, most)).toMatch(new RegExp(`^xx(${family})*${MORE}$`, "u"));
    for (let most = 6; most < 27; most += 1) expect(cutAtWord("{key=[REDACTED_GH_TOKEN],value}", most)).toMatch(/^\{key=?(\[REDACTED_GH_TOKEN\]\S*)?…$/);
    expect(wholeEntries(["npm test", "npm run build", "ls"], 12, " | ")).toEqual({ text: "npm test", left: 2 });
    expect(wholeEntries(["npm run build", "ls"], 5, " | ")).toEqual({ text: "ls", left: 1 });
  });
});
