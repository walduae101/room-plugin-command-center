// @vitest-environment jsdom
import Database from "better-sqlite3";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ExecutiveCenterDb } from "../src/server/db";
import { ensureExecutiveGmOpsThread } from "../src/server/orchestrator";
import { escalateToExecutiveGm } from "../src/server/escalations";
import {
  buildExecutivePortfolioSummary,
  formatLivePortfolioPulseForPrompt,
} from "../src/shared/executive-followups";
import {
  emptyBoardSnapshot,
  formatGmInstructions,
  formatProjectGmInstructions,
  BOARD_RECORD_RULE,
  INSTRUCTIONS_LIMIT,
  joinInstructions,
  PACE_RULE,
  type ProjectProfile,
} from "../src/shared/model";
import { formatOwnerGateRule, WHO_DECIDES_RULE } from "../src/shared/owner-gates";
import { answerRule } from "../src/shared/plain-answer";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import { setLocalLocale } from "../src/app/store";

function makePortfolioDb(): ExecutiveCenterDb {
  const sqlite = new Database(":memory:");
  const db = new ExecutiveCenterDb(sqlite);
  const names = [
    "Meridian",
    "Sable",
    "Atlas",
    "Tundra",
    "Basil",
    "ExecutiveCenter",
    "Cedar-Board",
    "Copper",
    "FernHill",
    "Harbor",
    "Kestrel",
    "MAPLE",
    "MarbleDownloader",
    "SandStone",
    "Tulip",
    "island-control",
  ];
  db.syncProjects(names.map((name) => ({ id: `proj_${name.toLowerCase()}`, name, kind: "standard" })));
  db.updateProjectProfile({ projectId: "proj_meridian", ultimateGoal: "Ship Meridian 10 games", autonomyMode: "full_autonomous" });
  db.updateProjectProfile({ projectId: "proj_sable", ultimateGoal: "Zero fee quality pipeline", autonomyMode: "full_autonomous" });
  db.updateProjectProfile({ projectId: "proj_atlas", ultimateGoal: "Ship Atlas Android", autonomyMode: "full_autonomous" });
  db.updateProjectProfile({ projectId: "proj_tundra", ultimateGoal: "Ready for shipping", autonomyMode: "full_autonomous" });

  const tM1 = db.createTask({ projectId: "proj_meridian", title: "M1 done" });
  db.updateTask(tM1.id, { stage: "done" }, "owner");
  const tM2 = db.createTask({ projectId: "proj_meridian", title: "M2 live" });
  db.updateTask(tM2.id, { stage: "doing" }, "owner");

  const tS1 = db.createTask({ projectId: "proj_sable", title: "S1 blocked" });
  db.updateTask(tS1.id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "owner");
  const tS2 = db.createTask({ projectId: "proj_sable", title: "S2 doing" });
  db.updateTask(tS2.id, { stage: "doing" }, "owner");

  const tA1 = db.createTask({ projectId: "proj_atlas", title: "A1 doing" });
  db.updateTask(tA1.id, { stage: "doing" }, "owner");

  const tT1 = db.createTask({ projectId: "proj_tundra", title: "T1 shipped" });
  db.updateTask(tT1.id, { stage: "done" }, "owner");

  return db;
}

describe("what the Executive GM knows, and his chat inside Cloudroom", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    setLocalLocale("ar");
  });

  it("sorts all 16 projects by where they stand and names every one without a goal", () => {
    const db = makePortfolioDb();
    const snap = db.getSnapshot();
    const summary = buildExecutivePortfolioSummary(snap);
    expect(summary.totalProjects).toBe(16);
    expect(summary.activeProjects).toHaveLength(3);
    expect(summary.completedProjects).toHaveLength(1);
    expect(summary.noGoalProjects).toHaveLength(12);

    // Prompt pulse stays compact and lists all 12 goalless projects
    const pulse = formatLivePortfolioPulseForPrompt(snap, "ar");
    expect(pulse.length).toBeLessThanOrEqual(900);
    expect(pulse).toContain("Basil");
    expect(pulse).toContain("SandStone");
  });

  it("keeps formatGmInstructions within the limit of the host with 16 projects and lists every goalless & completed project", () => {
    const db = makePortfolioDb();
    const snap = db.getSnapshot();
    const instructions = formatGmInstructions(snap, null);
    expect(instructions.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);
    expect(instructions).toContain("Strategic Portfolio Coach");
    expect(instructions).toContain("Completed 100%");
    expect(instructions).toContain("Tundra");
    expect(instructions).toContain("No Goal Yet (12)");
    for (const name of ["Basil", "ExecutiveCenter", "Cedar-Board", "Copper", "FernHill", "Harbor", "Kestrel", "MAPLE", "MarbleDownloader", "SandStone", "Tulip", "island-control"]) {
      expect(instructions).toContain(name);
    }
  });

  // On 29 December 2026 the rule about what he is asked stood behind the lists, and with real data no project manager got it.
  it("gives a project manager every rule whole, however long the lists behind them are", () => {
    const db = makePortfolioDb();
    const { projectId } = db.getSnapshot().projects[0]!;
    const many = (what: string) => Array.from({ length: 12 }, (_, i) => `${what} ${i}: ${"word ".repeat(30)}`);
    db.upsertProjectMemory({ projectId, pinnedOwnerRules: many("Rule").join("\n"), doNotBreak: many("Keep"), userPreferences: many("Wish"), achievedWork: many("Done"), architectureNotes: [], sourceThreads: [], gitHeadSha: null, gitBranch: null, checkpointRef: null, checkpointSha: null, checkpointCreatedAt: null, sourceFingerprint: "test", syncedAt: 1, usedAi: false });
    const snap = db.getSnapshot();
    const project = snap.projects.find((p) => p.projectId === projectId)!;
    const text = formatProjectGmInstructions(snap, project, "c".repeat(600), "m".repeat(900), "d".repeat(350));
    const asSent = joinInstructions([formatOwnerGateRule("hq_ask_owner_decision"), text], "\n\n");
    expect(asSent).toContain("Project Memory");
    expect(asSent.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);
    for (const rule of [WHO_DECIDES_RULE, PACE_RULE, BOARD_RECORD_RULE, answerRule(snap.locale === "ar"), "Owner Authority Rule", "never straight to the owner", "Your folder is only for reading"]) {
      expect(asSent).toContain(rule);
    }
  });

  // He got "48/48 and 200 fingerprints, still on HOLD" as an answer.
  it("has both kinds of managers begin every answer with plain words in the language of the page", () => {
    const db = makePortfolioDb();
    for (const [locale, words] of [["ar", "standard Arabic, never dialect: what he has now"], ["en", "everyday words: what he has now"]] as const) {
      db.setLocale(locale);
      const snap = db.getSnapshot();
      const long = "x".repeat(900);
      for (const instructions of [formatGmInstructions(snap, null, long, "", long), formatProjectGmInstructions(snap, snap.projects[0]!, long, "", long)]) {
        expect(instructions).toContain(answerRule(locale === "ar"));
        expect(instructions).toContain(words);
      }
    }
  });

  it("asks both kinds of managers for small batches, never for a plan in months", () => {
    const snap = makePortfolioDb().getSnapshot();
    const project = snap.projects[0]!;
    // Long digests push the end past the host's limit: the rule has to stand before that.
    const long = "x".repeat(900);
    for (const instructions of [
      formatGmInstructions(snap, null),
      formatGmInstructions(snap, null, long, "", long),
      formatGmInstructions(snap, project.projectId, long, "", long),
      formatProjectGmInstructions(snap, project),
      formatProjectGmInstructions(snap, project, long, "", long),
    ]) {
      expect(instructions).toContain(PACE_RULE);
      expect(instructions.replace(PACE_RULE, "")).not.toMatch(/\bmonths?\b|\bquarters?\b|long-term/i);
    }
  });

  it("suppresses only Cloudroom static Follow-ups card when hideNativeFollowUps=true", async () => {
    const view = renderSlot(
      {
        component: () => (
          <InteractiveLinkBoundary locale="ar" hideNativeFollowUps>
            <div data-markdown-preview="true">
              <p>Assistant message with word Follow-ups inside text</p>
            </div>
            <div data-testid="native-fu-card">
              <span>Follow-ups</span>
              <button type="button">Send</button>
            </div>
            <div data-testid="composer">
              <textarea placeholder="Reply" />
            </div>
          </InteractiveLinkBoundary>
        ),
      },
      {},
      { rpc: {} },
    );

    await waitFor(() => {
      const card = view.container.querySelector('[data-testid="native-fu-card"]');
      expect(card?.getAttribute("data-cc-native-followups-suppressed")).toBe("true");
    });
    const msg = view.container.querySelector('[data-markdown-preview="true"]');
    expect(msg?.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    const composer = view.container.querySelector('[data-testid="composer"]');
    expect(composer?.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    view.lifecycle.unmount();
  });

  it("hides the whole card of guessed follow-ups, not only its header", async () => {
    // The markup of the chat-personas plugin, which draws that card.
    const css = await readFile("app.css", "utf8");
    const rules = css.match(/^[^{}]*\.cp-fu-banner[^{}]*\{[^}]*\}/gm) ?? [];
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = rules.join("\n");
    const card = (hides: boolean) =>
      renderSlot(
        {
          component: () => (
            <InteractiveLinkBoundary locale="ar" hideNativeFollowUps={hides}>
              <div data-app-composer="" data-promptbox-shell="">
                <div>
                  <div className="cp-fu-banner" role="group" aria-label="Suggested follow-ups" data-cp-owned="true">
                    <div className="cp-fu-header">
                      <span className="cp-fu-title">Follow-ups</span>
                      <button type="button" aria-label="Dismiss follow-ups" />
                    </div>
                    <ul className="cp-fu-list">
                      <li>
                        <button type="button" className="cp-fu-option">
                          <span className="cp-fu-opt-cta">Send ↵</span>
                        </button>
                      </li>
                    </ul>
                  </div>
                </div>
                <textarea placeholder="Reply" />
              </div>
            </InteractiveLinkBoundary>
          ),
        },
        {},
        { rpc: {} },
      );
    const displayOf = (view: ReturnType<typeof card>, what: string) =>
      getComputedStyle(view.container.querySelector(what)!).display;
    const hidden = card(true);
    expect(displayOf(hidden, ".cp-fu-banner")).toBe("none");
    expect(displayOf(hidden, "textarea")).not.toBe("none");
    hidden.lifecycle.unmount();
    // The chat with an agent keeps them.
    const shown = card(false);
    expect(displayOf(shown, ".cp-fu-banner")).not.toBe("none");
    shown.lifecycle.unmount();
    style.remove();
  });

  it("never suppresses composer shell, editor, or enhance banners when ProseMirror locks or remounts", async () => {
    const view = renderSlot(
      {
        component: () => (
          <InteractiveLinkBoundary locale="ar" hideNativeFollowUps>
            <div data-app-composer="" data-app-composer-role="primary" data-promptbox-shell="" className="space-y-2">
              <div data-testid="banner-stack" className="grid gap-2">
                <section data-testid="native-followups-section" aria-label="followups" className="empty:hidden">
                  <div role="group" aria-label="Suggested follow-ups">
                    <span>Follow-ups</span>
                    <button type="button">Send</button>
                  </div>
                </section>
                <div data-testid="enhance-banner">
                  <span>Enhancing prompt...</span>
                  <button type="button">Send</button>
                </div>
              </div>
              <div data-testid="composer-anchor" data-follow-up-composer-anchor="">
                <div data-promptbox-input-region="">
                  <div
                    data-testid="pm-editor"
                    data-promptbox-editor-content=""
                    className="ProseMirror"
                    contentEditable={true}
                    suppressContentEditableWarning
                  >
                    Draft prompt
                  </div>
                </div>
                <div data-prompt-shaper-actions="">
                  <button type="button">Improve prompt</button>
                </div>
              </div>
            </div>
          </InteractiveLinkBoundary>
        ),
      },
      {},
      { rpc: {} },
    );

    const appComposer = view.container.querySelector("[data-app-composer]") as HTMLElement;
    const bannerStack = view.container.querySelector('[data-testid="banner-stack"]') as HTMLElement;
    const followupsSection = view.container.querySelector('[data-testid="native-followups-section"]') as HTMLElement;
    const enhanceBanner = view.container.querySelector('[data-testid="enhance-banner"]') as HTMLElement;
    const anchor = view.container.querySelector('[data-testid="composer-anchor"]') as HTMLElement;
    const editor = view.container.querySelector('[data-testid="pm-editor"]') as HTMLElement;
    const shaper = view.container.querySelector("[data-prompt-shaper-actions]") as HTMLElement;

    await waitFor(() => {
      expect(followupsSection.getAttribute("data-cc-native-followups-suppressed")).toBe("true");
    });
    expect(bannerStack.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(enhanceBanner.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(anchor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();

    // Simulate improve-prompt calling setInputLock(true) and mutating shaper actions.
    editor.setAttribute("contenteditable", "false");
    const spinner = document.createElement("span");
    spinner.textContent = "Working";
    shaper.appendChild(spinner);
    await new Promise((r) => setTimeout(r, 180));

    expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(anchor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(editor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(enhanceBanner.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(bannerStack.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(followupsSection.getAttribute("data-cc-native-followups-suppressed")).toBe("true");

    // Simulate .ProseMirror temporarily unmounting inside [data-follow-up-composer-anchor].
    editor.remove();
    await new Promise((r) => setTimeout(r, 180));
    expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(anchor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();

    // Verify self-healing removes a stale suppression attribute from protected composer chrome.
    appComposer.setAttribute("data-cc-native-followups-suppressed", "true");
    const pulse = document.createElement("span");
    shaper.appendChild(pulse);
    await waitFor(() => {
      expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    });

    view.lifecycle.unmount();
  });

  it("routes L2 Executive escalations to hidden executiveOpsThreadId without polluting visible gmThreadId", async () => {
    const db = makePortfolioDb();
    db.setGmThreadId("thr_exec_visible");
    const task = db.getSnapshot().tasks.find((t) => t.projectId === "proj_meridian")!;
    const esc = db.createEscalation({
      projectId: "proj_meridian",
      taskId: task.id,
      obstacleSummary: "Build loop failure",
      level: "project_gm",
    });

    const sent: Array<{ threadId: string; text: string }> = [];
    const spawned: Array<{ visibility?: string; title?: string; pluginMetadata?: Record<string, unknown> }> = [];
    const mockRoom = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: {
          list: vi.fn(async () => [{ id: "proj_meridian", name: "Meridian", kind: "standard" }]),
        },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_meridian", status: "idle" } as never),
          ),
          spawn: vi.fn(async (args: { visibility?: string; title?: string; pluginMetadata?: Record<string, unknown> }) => {
            spawned.push(args);
            return makeThreadResponse({
              id: "thr_exec_ops_hidden",
              projectId: "proj_meridian",
              title: String(args.title ?? ""),
            });
          }),
          send: vi.fn(async (args: { threadId: string; input: Array<{ text?: string }> }) => {
            sent.push({ threadId: args.threadId, text: args.input[0]?.text ?? "" });
            return { ok: true };
          }),
          archive: vi.fn(async () => undefined),
        },
      },
    } as unknown as Parameters<typeof ensureExecutiveGmOpsThread>[0];

    await escalateToExecutiveGm(mockRoom, db, {
      escalationId: esc.id,
      l1Summary: "Could not solve in L1",
      whatWasTried: "Tried twice",
    });

    expect(db.getExecutiveOpsThreadId()).toBe("thr_exec_ops_hidden");
    expect(spawned[0]?.visibility).toBe("hidden");
    expect(spawned[0]?.pluginMetadata?.ops).toBe(true);
    expect(sent.some((m) => m.threadId === "thr_exec_ops_hidden")).toBe(true);
    expect(sent.some((m) => m.threadId === "thr_exec_visible")).toBe(false);
    // Unused import guard for emptyBoardSnapshot / ProjectProfile
    const _snap = emptyBoardSnapshot(1);
    const _p: ProjectProfile | null = _snap.projects[0] ?? null;
    expect(_p).toBeNull();
  });
});
