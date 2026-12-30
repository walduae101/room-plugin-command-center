import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { buildDecisionUiSpec, buildEscalationUiSpec } from "../src/server/generative-ui";
import { buildLiveSnapshot } from "../src/server/orchestrator";
import { rpcContract } from "../src/server/rpc-contract";

// Regression guard for "rpc output validation failed" (getBoardSnapshot,
// repeatOwnerAction, updateTask, markTakeoverHumanActive): every snapshot variant the
// server can return must satisfy the output schemas once the board holds real-shaped rows.
function seedBoard() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([
    { id: "proj_alpha", name: "Alpha", gitRemoteUrl: null, sources: [{ path: "C:/projects/alpha", isDefault: true }] },
    { id: "proj_personal", name: "Personal", kind: "personal" },
  ]);
  const base = db.createTask({ projectId: "proj_alpha", title: "Base API", ownedPaths: ["src/api"] });
  const task = db.createTask({
    projectId: "proj_alpha",
    title: "واجهة الإعدادات",
    riskLevel: "high",
    useSwarm: true,
    humanOnlyReason: "physical_device_or_hardware",
    humanOnlyJustification: "Needs the owner's phone",
  });
  db.setTaskDependencies(task.id, [base.id]);
  db.createSubtask({ taskId: task.id, title: "Wire settings RPC" });
  db.addEvidence({ taskId: task.id, summary: "12/12 tests", highlights: ["typecheck 0"], caveats: [] });
  const escalation = db.createEscalation({
    projectId: "proj_alpha",
    taskId: task.id,
    obstacleSummary: "Provider rate limit",
    choices: ["wait", "switch"],
  });
  const takeover = db.createTakeoverSession({
    taskId: task.id,
    projectId: "proj_alpha",
    threadId: "thr_worker_1",
    kind: "browser_auth",
    summary: "Sign in required",
  });
  db.setFocusedProjectId("proj_alpha");
  return { db, task, escalation, takeover };
}

type Parseable = { safeParse: (v: unknown) => { success: boolean; error?: { issues: unknown[] } } };
const outputOf = (name: keyof typeof rpcContract): Parseable =>
  (rpcContract[name] as unknown as { output: Parseable }).output;

describe("RPC output contract vs real-shaped SQLite snapshots", () => {
  it("accepts raw, lite and full snapshots for every snapshot-returning RPC", () => {
    const { db } = seedBoard();
    const variants = {
      raw: db.getSnapshot(),
      lite: buildLiveSnapshot(db, { lite: true }),
      full: buildLiveSnapshot(db, {}),
    };
    for (const [label, snapshot] of Object.entries(variants)) {
      for (const name of ["getBoardSnapshot", "repeatOwnerAction", "updateTask"] as const) {
        const result = outputOf(name).safeParse({ snapshot });
        expect(result.error?.issues ?? [], `${label}:${name}`).toEqual([]);
      }
    }
  });

  it("keeps every snapshot valid when questions and owner cards carry generated layouts", () => {
    const { db, task, escalation } = seedBoard();
    const long = "نص طويل جدًا ".repeat(120);
    const ask = (input: { prompt: string; choices: string[]; recommendation?: string; recommendedChoices?: string[] }) => {
      const card = db.askDecision({ projectId: "proj_alpha", taskId: task.id, ...input });
      const stored = db.getSnapshot().decisions.find((d) => d.id === card.id)!;
      db.updateDecisionUiSpec(card.id, buildDecisionUiSpec(stored, "ar"));
      return card;
    };
    // One recommended choice and one without any text of its own: the everyday question.
    const everyday = ask({
      prompt: "Which report opens first?",
      choices: ["Sales", "Stock"],
      recommendation: "Sales is used daily",
      recommendedChoices: ["Sales"],
    });
    ask({ prompt: "Which color?", choices: ["Blue", "Green"] });
    ask({ prompt: long, choices: [long, "Short"], recommendation: long, recommendedChoices: [long] });
    db.updateEscalationUiSpec(escalation.id, buildEscalationUiSpec(db.getEscalation(escalation.id)!, long, "ar"));
    // A layout written by an older build that no longer satisfies the schema must not take the board down.
    const legacy = ask({ prompt: "Legacy row", choices: ["A", "B"] });
    db.updateDecisionUiSpec(legacy.id, { version: 1, blocks: [{ type: "comparison_matrix", options: [] }] } as never);

    const check = (label: string) => {
      for (const [variant, snapshot] of Object.entries({
        raw: db.getSnapshot(),
        lite: buildLiveSnapshot(db, { lite: true }),
        full: buildLiveSnapshot(db, {}),
      })) {
        const result = outputOf("getBoardSnapshot").safeParse({ snapshot });
        expect(result.error?.issues ?? [], `${label}:${variant}`).toEqual([]);
      }
    };
    check("open");
    db.answerDecision(everyday.id, "Sales");
    check("answered");

    const decisions = db.getSnapshot().decisions;
    const matrix = decisions
      .find((d) => d.id === everyday.id)
      ?.uiSpec?.blocks.find((b) => b.type === "comparison_matrix");
    expect(matrix && "options" in matrix ? matrix.options.map((o) => ("title" in o ? o.title : "")) : []).toEqual([
      "Sales",
      "Stock",
    ]);
    expect(decisions.find((d) => d.id === legacy.id)?.uiSpec).toBeNull();
  });

  it("accepts the markTakeoverHumanActive payload with a real takeover session", () => {
    const { db, takeover } = seedBoard();
    const session = db.getTakeoverSession(takeover.id);
    expect(session).not.toBeNull();
    const result = outputOf("markTakeoverHumanActive").safeParse({
      session,
      threadId: takeover.threadId,
      stopUnconfirmed: false,
      snapshot: buildLiveSnapshot(db, { lite: true }),
    });
    expect(result.error?.issues ?? []).toEqual([]);
  });

});
