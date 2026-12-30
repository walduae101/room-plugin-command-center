// @vitest-environment jsdom
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { act, cleanup, configure, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { NOT_DONE, ownerErrorText } from "../src/app/owner-errors";
import { nobodyStarts } from "../src/server/project-stop";
import { ProjectReferencesPanel } from "../src/app/ProjectReferencesPanel";
import { SavedStrip } from "../src/app/saved-setting";
import { TaskDetails } from "../src/app/TaskSheet";
import {
  applySnapshot,
  resetUiStateForTest,
  setActiveTab,
  setSelectedProjectId,
  useBoardUi,
} from "../src/app/store";
import { keptState } from "../src/app/ui";
import { READ_RPCS } from "../src/server/rpc-contract";
import { FIELD_LIMITS } from "../src/shared/field-limits";
import type { BoardSnapshot, TaskItem } from "../src/shared/ui-model";
import { toast as say } from "../src/app/toast";
import { RTL } from "./toast-fixture";
import { byHand, createFakePluginHost } from "./by-hand";
import { parseCss } from "./css-look";

// A busy computer needs more than the default times; a wait still ends as soon as it is over.
vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });

type Locale = "ar" | "en";
type RpcHandlers = Record<string, (input: never) => unknown>;

const NO_ANSWER = {
  ar: "لم يصل رد من Cloudroom. تأكد من الاتصال وانظر إلى اللوحة، ثم حاول مرة أخرى.",
  en: "Cloudroom did not answer. Check the connection and the board, then try again.",
};
const NOT_ACCEPTED = {
  ar: "لم تُقبل هذه البيانات. اختصر النصوص الطويلة ثم حاول مرة أخرى.",
  en: "These entries were not accepted. Shorten long texts, then try again.",
};
/** A full page on a busy computer. */
const PAGE = 120_000;

const leftOvers: string[] = [];
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
  while (leftOvers.length > 0) {
    await rm(leftOvers.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

/** The real server, and the client's line to it, which can break or be slow for single calls. */
async function realBoard(locale: Locale, projects = ["Alpha"]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-feedback-"));
  leftOvers.push(dir);
  const faults: { spawn?: Error; projects?: Error } = {};
  let seq = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [] },
      projects: {
        list: async () => {
          if (faults.projects) throw faults.projects;
          return projects.map((name, i) => ({
            id: `proj_${i}`, name, kind: "standard", gitRemoteUrl: null, createdAt: i + 1, updatedAt: i + 1,
          }));
        },
        update: async () => {
          throw faults.projects;
        },
      },
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          if (faults.spawn) throw faults.spawn;
          return makeThreadResponse({ id: `thr_${(seq += 1)}`, projectId: String(args.projectId), title: String(args.title ?? "") });
        },
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_0" }),
        stop: async () => ({ ok: true }),
        send: async () => ({ ok: true }),
        output: async () => ({ output: "" }),
        // A start that failed left no agent behind.
        experimental_findByRequestId: async () => ({ state: "none", threadId: null, thread: null }),
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        }),
      },
    } as never,
  });
  await plugin(bb);
  const rpc = harness.behavior.callRpc;
  const board = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
  await board();
  await rpc("setLocale", { locale });

  const lost = new Set<string>();
  const held = new Map<string, Promise<unknown>>();
  const client = new Proxy({} as RpcHandlers, {
    get: (_none, method: string) => async (input: unknown) => {
      await held.get(method);
      if (lost.has(method)) throw new TypeError("Failed to fetch");
      return rpc(method, input);
    },
  });
  const addTask = async (title: string, patch: object = {}): Promise<TaskItem> => {
    const { snapshot } = (await byHand(harness).createTask({
      projectId: "proj_0", title, ownerKind: "human", useSwarm: false, ...patch,
    })) as { snapshot: BoardSnapshot };
    return snapshot.tasks.find((t) => t.title === title)!;
  };
  return { bb, harness, rpc, board, client, lost, held, faults, addTask };
}

async function openPlan(board: Awaited<ReturnType<typeof realBoard>>) {
  const app = await loadPluginApp(() => import("../app"));
  applySnapshot(await board.board(), { source: "rpc" });
  setSelectedProjectId("proj_0");
  setActiveTab("plan");
  const page = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: board.client as never });
  await settle();
  return page;
}

describe("the forms and buttons of the board", () => {
  it.each(["ar", "en"] as const)(
    "a lost connection or a refused text is said once in plain words, and what was typed stays (%s)",
    async (locale) => {
      const ar = locale === "ar";
      const board = await realBoard(locale);
      await board.addTask("Paint the door");
      const page = await openPlan(board);
      const error = vi.spyOn(toast, "error");
      const press = (name: string | RegExp) => fireEvent.click(page.getAllByRole("button", { name })[0]!);
      const said = async (text: string) => {
        await waitFor(() => expect(error).toHaveBeenCalled());
        await settle();
        expect(error.mock.calls).toEqual([ar ? [text, RTL] : [text]]);
        error.mockClear();
      };

      const goal = () => page.getByRole("textbox", { name: ar ? "هدف المشروع" : "The goal of the project" }) as HTMLTextAreaElement;
      const type = (value: string) => fireEvent.change(goal(), { target: { value } });
      const save = ar ? "ابدأ" : "Start";
      board.lost.add("updateProjectProfile");
      type("A house that opens");
      press(save);
      await said(NO_ANSWER[locale]);
      expect(goal().value).toBe("A house that opens");
      board.lost.delete("updateProjectProfile");

      // The browser itself stops at the limit; the server refuses what still gets past it.
      const limit = FIELD_LIMITS.projectGoal;
      expect(goal().maxLength).toBe(limit);
      expect(page.queryByRole("alert")).toBeNull();
      type("x".repeat(limit));
      expect(page.getByRole("alert").textContent).toContain(String(limit));
      type("x".repeat(limit + 1));
      press(save);
      await said(NOT_ACCEPTED[locale]);
      expect(goal().value).toHaveLength(limit + 1);

      type("A house that opens");
      press(save);
      await waitFor(() => expect(page.queryByRole("textbox", { name: ar ? "هدف المشروع" : "The goal of the project" })).toBeNull());
      expect(error).not.toHaveBeenCalled();
      expect((await board.board()).projects[0]!.ultimateGoal).toBe("A house that opens");

      // The page speaks the other language at once and goes back to the one that is saved.
      press(ar ? "رجوع إلى الرئيسية" : "Back to the home page");
      const [mine, other] = ar
        ? [{ title: "الإعدادات", language: "ar" }, { title: "Settings", language: "en" }]
        : [{ title: "Settings", language: "en" }, { title: "الإعدادات", language: "ar" }];
      const language = () => page.getByRole("combobox", { name: /^(اللغة|Language)$/ }) as HTMLSelectElement;
      const title = () => page.container.querySelector("h1")!.textContent;
      press(mine.title);
      board.lost.add("setLocale");
      fireEvent.change(language(), { target: { value: other.language } });
      expect(title()).toBe(other.title);
      await said(NO_ANSWER[locale]);
      expect(title()).toBe(mine.title);
      expect(language().value).toBe(mine.language);
    },
    PAGE,
  );

  it("an answer for the goal of one project does not replace the goal of the next one", async () => {
    const board = await realBoard("en", ["Alpha", "Beta"]);
    const page = await openPlan(board);
    const goal = () => page.getByRole("textbox", { name: "The goal of the project" }) as HTMLTextAreaElement;
    let release!: (value?: unknown) => void;
    board.held.set("startGoalAutopilot", new Promise((resolve) => (release = resolve)));
    fireEvent.change(goal(), { target: { value: "Sell shoes in Dubai" } });
    fireEvent.click(page.getByRole("button", { name: "Start" }));
    act(() => setSelectedProjectId("proj_1"));
    await settle();
    fireEvent.change(goal(), { target: { value: "Teach chess" } });
    await act(async () => release());
    await waitFor(async () => expect((await board.board()).projects[0]!.ultimateGoal).toContain("Sell shoes in Dubai"));
    await settle();
    expect(goal().value).toBe("Teach chess");
  }, PAGE);

  it("a task is not called started when it has to wait or could not start", async () => {
    const board = await realBoard("en");
    const paint = await board.addTask("Buy paint");
    const door = await board.addTask("Paint the door", { ownerKind: "agent" });
    const success = vi.spyOn(toast, "success");
    const info = vi.spyOn(toast, "info");
    const error = vi.spyOn(toast, "error");
    const panel = renderSlot(
      { component: TaskDetails },
      { task: door, seat: null, subtasks: [], evidence: [], pipeline: null, locale: "en" },
      { pluginId: "executive-center", rpc: board.client as never },
    );
    const start = () => fireEvent.click(panel.getByRole("button", { name: "Start now" }));
    byHand(board.harness).setTaskDependencies({ taskId: door.id, dependsOn: [paint.id] });
    start();
    await waitFor(() => expect(info).toHaveBeenCalled());
    expect(info.mock.calls).toEqual([
      ["It waits its turn and starts by itself", { description: 'Waiting for "\u2068Buy paint\u2069" to finish' }],
    ]);
    expect(success).not.toHaveBeenCalled();

    byHand(board.harness).setTaskDependencies({ taskId: door.id, dependsOn: [] });
    board.faults.spawn = new Error("spawn ENOENT");
    info.mockClear();
    start();
    // The board tries again by itself and says when.
    await waitFor(() =>
      expect(info.mock.calls).toEqual([
        ["It waits its turn and starts by itself", { description: expect.stringMatching(/start.+next try at/i) }],
      ]),
    );
    expect(error).not.toHaveBeenCalled();
    board.faults.spawn = undefined;
    start();
    await waitFor(() => expect(success.mock.calls).toEqual([["The work has started"]]));
  }, PAGE);

  it("the reasons that the real server gives are said in the owner's words", async () => {
    const board = await realBoard("ar");
    const first = await board.addTask("Paint the door");
    const refusals: Array<[method: string, input: object, words: string]> = [
      ["dispatchTask", { taskId: "gone" }, "لم يعد هذا موجوداً"],
      ["updateTask", { id: first.id, title: "x".repeat(FIELD_LIMITS.taskTitle + 1) }, "لم تُقبل هذه البيانات"],
      ["dispatchTask", { taskId: first.id }, "هذه المهمة بيدك أنت"],
      ["steerRunningTask", { taskId: first.id, message: "Faster" }, "لا يعمل أحد على هذه المهمة الآن"],
      ["addProjectReferenceLink", { projectId: "proj_0", url: "no address" }, "اكتب رابطاً كاملاً"],
      ["addProjectReferenceLink", { projectId: "proj_0", url: "ftp://example.com/a" }, "اكتب رابطاً كاملاً"],
      ["addProjectReferenceFile", { projectId: "proj_0", filename: "a.exe", dataBase64: "TVo=" }, "لأسباب أمنية"],
    ];
    const checkRefusals = async (rows: typeof refusals) => {
      for (const [method, input, words] of rows) {
        const err = await board.rpc(method, input).then(() => "it worked", (reason: unknown) => reason);
        expect(ownerErrorText(err, NOT_DONE, true), `${method}: ${String(err)}`).toContain(words);
      }
    };
    await checkRefusals(refusals);
    board.faults.projects = new Error("socket hang up");
    const hide = { projectId: "proj_0", hidden: true };
    await checkRefusals([
      ["syncCloudroomProjects", {}, "لم يُجب Cloudroom عن قائمة المشاريع"],
      ["manageCloudroomProject", hide, "لم يحفظ Cloudroom التغيير"],
    ]);
    board.faults.projects = Object.assign(new Error("Project not found"), { status: 404 });
    await checkRefusals([["manageCloudroomProject", hide, "حُذف هذا المشروع من Cloudroom"]]);

  }, PAGE);

  it("a sentence that the server words itself reaches him as it is", () => {
    const root = path.resolve(import.meta.dirname, "..");
    // The windows about projects show every answer of the server as it is.
    const inProjectWindows = ["board-language.ts", "github-import.ts", "new-project.ts", "project-merge.ts"];
    const server = fs.readFileSync(path.join(root, "server.ts"), "utf8");
    const text = [
      server.replace(/ async (?:manage|delete)CloudroomProject\(.*?\n    \},/gs, ""),
      ...fs
        .readdirSync(path.join(root, "src/server"))
        .filter((file) => file.endsWith(".ts") && !inProjectWindows.includes(file))
        .map((file) => fs.readFileSync(path.join(root, "src/server", file), "utf8")),
    ].join("\n");
    const literal = (n: number) => `(["\`])((?:(?!\\${n})[^\\\\])+)\\${n}`;
    const thrown = new RegExp(
      `throw new (?:Owner)?Error\\(\\s*(?:(?:db\\.getLocale\\(\\) === "ar"|ar)\\s*\\?|(?:say|sayInBoardLanguage\\(db\\))\\()\\s*${literal(1)}\\s*[:,]\\s*${literal(3)}`,
      "g",
    );
    const own = [...text.matchAll(thrown)].map(([, , ar, , en]) => [ar!, en!].map((said) => said.replace(/\$\{[^}]+\}/g, "Honey")));
    expect(own.length).toBeGreaterThan(5);
    const board = (paused: object) => (locale: string) => ({ getLocale: () => locale, getProject: () => paused }) as never;
    for (const paused of [{ pausedByOwner: true }, { pausedByOwner: true, pauseReason: "budget" }]) {
      own.push(["ar", "en"].map((locale) => nobodyStarts(board(paused)(locale), "p").message));
    }
    for (const [inArabic, inEnglish] of own) {
      expect(ownerErrorText(new Error(inArabic), NOT_DONE, true)).toBe(inArabic);
      expect(ownerErrorText(new Error(inEnglish), NOT_DONE, false)).toBe(inEnglish);
    }
  });
});

describe("the small panels", () => {
  it("only the links that were not saved stay in the form, so none is added twice", async () => {
    const board = await realBoard("en");
    const panel = renderSlot(
      { component: ProjectReferencesPanel },
      { projectId: "proj_0", references: [], locale: "en" },
      { pluginId: "executive-center", rpc: board.client as never },
    );
    const error = vi.spyOn(toast, "error");
    fireEvent.click(panel.getByRole("button", { name: "Add a link" }));
    const links = () => panel.getByPlaceholderText(/^https:/) as HTMLTextAreaElement;
    fireEvent.change(links(), { target: { value: "https://a.example/\nnot a link\nhttps://b.example/" } });
    fireEvent.click(panel.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(links().value).toBe("not a link"));
    expect(error.mock.calls).toEqual([["Enter a full link that starts with https:// (not a link)"]]);
    expect((await board.board()).projectReferenceImages.map((r) => r.url)).toEqual(
      expect.arrayContaining(["https://a.example/", "https://b.example/"]),
    );
  });

  it("a link or a note that he removes comes back with one press, and his words wait while a form is closed", async () => {
    const board = await realBoard("en");
    const add = (name: string, input: unknown) => board.client[name]!(input as never);
    const note = { projectId: "proj_0", label: "Colours", noteText: "Blue and white." };
    const link = { projectId: "proj_0", label: "Our shop", url: "https://shop.example/" };
    await add("addProjectReferenceNote", note);
    await add("addProjectReferenceLink", link);
    applySnapshot(await board.board());
    const Page = () => (
      <>
        <ProjectReferencesPanel projectId="proj_0" references={useBoardUi().snapshot.projectReferenceImages} locale="en" />
        <SavedStrip locale="en" />
      </>
    );
    const page = renderSlot({ component: Page }, {}, { pluginId: "executive-center", rpc: board.client as never });
    // No count, no kinds in capital letters, no names of file types: only what he gave the team.
    const words = ["Add pictures or files", "Add a link", "Write a note", "Our shop", "shop.example", "Remove", "Colours", "Blue and white.", "Remove"];
    for (const word of words) expect(page.container.textContent).toContain(word);
    expect(page.container.textContent).toHaveLength(words.join("").length);
    for (const given of [note, link]) {
      fireEvent.click(page.getByRole("button", { name: `Remove: ${given.label}` }));
      await waitFor(() => expect(page.queryByText(given.label)).toBeNull());
      fireEvent.click(await page.findByRole("button", { name: "Undo" }));
      await waitFor(() => expect(page.queryByText(given.label)).toBeTruthy());
      expect((await board.board()).projectReferenceImages).toContainEqual(expect.objectContaining(given));
    }

    const form = () => page.getByRole("button", { name: "Write a note" });
    fireEvent.click(form());
    fireEvent.change(page.getByRole("textbox", { name: "The note" }), { target: { value: "Half a thought" } });
    fireEvent.click(form());
    expect(page.queryByRole("textbox", { name: "The note" })).toBeNull();
    fireEvent.click(form());
    expect((page.getByRole("textbox", { name: "The note" }) as HTMLTextAreaElement).value).toBe("Half a thought");
  });

  it("the proof the owner typed stays in the task panel when it was not saved", async () => {
    const board = await realBoard("en");
    const task = await board.addTask("Paint the door");
    const panel = renderSlot(
      { component: TaskDetails },
      { task, seat: null, subtasks: [], evidence: [], pipeline: null, locale: "en" },
      { pluginId: "executive-center", rpc: board.client as never },
    );
    const proof = () => panel.getByRole("textbox", { name: "Add what you found yourself" }) as HTMLInputElement;
    fireEvent.click(panel.getByRole("button", { name: "Technical details" }));
    const error = vi.spyOn(toast, "error");
    board.lost.add("submitEvidence");
    fireEvent.change(proof(), { target: { value: "It is blue now" } });
    fireEvent.submit(proof().form!);
    await waitFor(() => expect(error.mock.calls).toEqual([[NO_ANSWER.en]]));
    expect(proof().value).toBe("It is blue now");
    board.lost.clear();
    fireEvent.submit(proof().form!);
    await waitFor(() => expect(proof().value).toBe(""));
  });

  it("a note for one task is never sent with the next one", async () => {
    const board = await realBoard("en");
    await board.addTask("Paint the door", { ownerKind: "agent" });
    await board.addTask("Paint the window", { ownerKind: "agent" });
    const snapshot = await board.board();
    // Both are finished and wait for him.
    const tasks = snapshot.tasks.map((t) => ({ ...t, stage: "review" as const, reviewLane: "owner" as const }));
    applySnapshot({ ...snapshot, tasks });
    const [first, second] = ["Paint the door", "Paint the window"].map((title) => tasks.find((t) => t.title === title)!) as [TaskItem, TaskItem];
    const shown = (task: TaskItem) => ({
      task, seat: null, subtasks: [], evidence: [], pipeline: null, locale: "en" as const,
    });
    const panel = renderSlot({ component: TaskDetails }, shown(first), {
      pluginId: "executive-center",
      rpc: board.client as never,
    });
    const press = (name: string) => fireEvent.click(panel.getByRole("button", { name }));
    const words = () => panel.getByRole("textbox", { name: /Write a word|What should change/ }) as HTMLTextAreaElement;
    const proof = () => panel.getByRole("textbox", { name: "Add what you found yourself" }) as HTMLInputElement;
    const type = (field: HTMLElement) => fireEvent.change(field, { target: { value: "The door is dry" } });
    press("Technical details");
    press("Approve the work");
    type(words());
    press("Back");
    press("Ask for changes");
    type(words());
    type(proof());

    panel.lifecycle.rerender(<TaskDetails {...shown(second)} />);
    await settle();
    expect(panel.queryByRole("textbox", { name: "What should change?" })).toBeNull();
    press("Approve the work");
    expect([words().value, proof().value]).toEqual(["", ""]);
    fireEvent.change(words(), { target: { value: "I looked at it" } });
    press("Approve it anyway");
    await waitFor(() => expect(panel.rpcCalls.map((c) => c.method)).toContain("holdOwnerAction"));
    expect(panel.rpcCalls.filter((c) => c.method === "holdOwnerAction").map((c) => c.input)).toEqual([
      { kind: "approve", id: second.id, note: "I looked at it" },
    ]);
  });
});

/** The agents of one project, the night and the two project dialogs: other packages own them, and their gaps are known. */
const LEFT_TO_OTHERS = new Set([
  "ProjectManagerModal.tsx", "ProjectMergeModal.tsx",
]);
/** Calls that work without the owner asking for anything, so he has nothing to be told. */
const UNASKED = new Set(["checkSignIns", "focusGmProject", "markOvernightRead", "runPreflightCheck"]);
/** Reads that stand behind a button. */
const ASKED_READS = new Set(["previewOvernightRollback"]);

describe("the code of the client", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const files = [
    "app.tsx",
    ...fs.readdirSync(path.join(root, "src/app"))
      .filter((f) => /\.tsx?$/.test(f) && !LEFT_TO_OTHERS.has(f))
      .map((f) => `src/app/${f}`),
  ].map((name) => {
    const text = fs.readFileSync(path.join(root, name), "utf8");
    const kind = name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    return { name, source: ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind) };
  });
  const walk = (node: ts.Node, visit: (n: ts.Node) => void) => {
    visit(node);
    ts.forEachChild(node, (child) => walk(child, visit));
  };
  const everywhere = (find: (node: ts.Node, at: string) => string | undefined): string[] => {
    const found: string[] = [];
    for (const { name, source } of files) {
      walk(source, (node) => {
        const at = `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        const problem = find(node, at);
        if (problem) found.push(`${at} ${problem}`);
      });
    }
    return found;
  };

  it("no middle dot stands between two texts: a comma does, or the space that the rows of results use", () => {
    const dots = everywhere((node) => {
      const text = ts.isJsxText(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : "";
      return /[·•]/.test(text) ? text.trim() : undefined;
    });
    expect(dots).toEqual([]);
  });

  const calledName = (call: ts.CallExpression) => call.expression.getText().replace(/\s+/g, "");
  const isFunction = (n: ts.Node | undefined): n is ts.ArrowFunction | ts.FunctionExpression =>
    n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

  /** What becomes of a failure of this call: the owner is told, it is swallowed, or nobody catches it. */
  function fate(call: ts.Node): "told" | "swallowed" | "lost" {
    let node = call;
    for (;;) {
      const access = node.parent;
      if (!ts.isPropertyAccessExpression(access) || access.expression !== node) break;
      const chained = access.parent;
      if (!ts.isCallExpression(chained)) break;
      const handler = access.name.text === "catch" ? chained.arguments[0] : access.name.text === "then" ? chained.arguments[1] : undefined;
      if (handler) {
        const empty = isFunction(handler) &&
          (ts.isBlock(handler.body) ? handler.body.statements.length === 0 : handler.body.getText() === "undefined");
        return empty ? "swallowed" : "told";
      }
      node = chained;
    }
    // `return call()` or `() => call()`: whoever runs the function gets the failure.
    const user = ts.isArrowFunction(node.parent) && node.parent.body === node
      ? node.parent
      : ts.isReturnStatement(node.parent) || ts.isAwaitExpression(node.parent)
        ? ts.findAncestor(node, isFunction)
        : undefined;
    for (let up: ts.Node = node; ts.isAwaitExpression(node.parent) && up !== user && up.parent; up = up.parent) {
      if (ts.isTryStatement(up.parent) && up.parent.tryBlock === up && up.parent.catchClause) {
        return up.parent.catchClause.block.statements.length > 0 ? "told" : "swallowed";
      }
    }
    if (user && ts.isCallExpression(user.parent)) {
      // The task panel, the safety points and the settings have a wrapper of their own that tells the owner.
      return /^(act|runAction|run|save|put|changeAll)$/.test(calledName(user.parent)) ? "told" : fate(user.parent);
    }
    // `const put = () => call()`: it is told when every place that uses `put` tells it.
    if (user && ts.isVariableDeclaration(user.parent)) {
      const name = user.parent.name.getText();
      const uses: Array<ReturnType<typeof fate>> = [];
      walk(user.getSourceFile(), (n) => {
        if (!ts.isIdentifier(n) || n.text !== name || n.parent === user.parent || !ts.isCallExpression(n.parent)) return;
        // `save` tells it, and so does `change`, by which the settings of one project save.
        uses.push(n.parent.expression === n ? fate(n.parent) : /^(save|change)$/.test(calledName(n.parent)) ? "told" : "lost");
      });
      return uses.length === 0 ? "lost" : (uses.find((end) => end !== "told") ?? "told");
    }
    return "lost";
  }

  it("has no call to the server that can fail without a word", () => {
    const reads: ReadonlySet<string> = new Set(READ_RPCS);
    let calls = 0;
    const silent = everywhere((node) => {
      if (!ts.isCallExpression(node) || !/rpc\.call$/i.test(calledName(node))) return undefined;
      calls += 1;
      const method = node.arguments[0]!.getText().replace(/"/g, "");
      const end = fate(node);
      const background = (reads.has(method) && !ASKED_READS.has(method)) || UNASKED.has(method);
      return end === "told" || (end === "swallowed" && background) ? undefined : `${method}: ${end}`;
    });
    expect(silent).toEqual([]);
    expect(calls).toBeGreaterThan(80);
  });

  it("shows no raw error text: a message says what happened in the owner's words", () => {
    const raw = everywhere((node) => {
      if (!ts.isCallExpression(node) || !/^toast(\.\w+)?$/.test(calledName(node))) return undefined;
      let problem: string | undefined;
      const look = (n: ts.Node) => {
        // The button of a message has calls of its own, which are looked at by themselves.
        if (isFunction(n) || (ts.isCallExpression(n) && calledName(n) === "ownerErrorText")) return;
        if (ts.isPropertyAccessExpression(n) && n.name.text === "error" && n.expression.getText() !== "toast") {
          problem = n.getText();
        }
        if (ts.isIdentifier(n) && isCaughtError(n)) problem = n.parent.getText();
        ts.forEachChild(n, look);
      };
      node.arguments.forEach(look);
      return problem;
    });
    expect(raw).toEqual([]);
  });

  /** The name of the error in a surrounding `catch (err)` or `.catch((err) => …)`. */
  function isCaughtError(name: ts.Identifier): boolean {
    return Boolean(
      ts.findAncestor(name, (up) => {
        if (ts.isCatchClause(up)) return up.variableDeclaration?.name.getText() === name.text;
        return (
          isFunction(up) &&
          up.parameters[0]?.name.getText() === name.text &&
          ts.isCallExpression(up.parent) &&
          /\.catch$/.test(calledName(up.parent))
        );
      }),
    );
  }

  const attributes = (node: ts.Node) =>
    ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)
      ? Object.fromEntries(
          node.attributes.properties.filter(ts.isJsxAttribute).map((a) => [a.name.getText(), a.initializer?.getText() ?? "true"]),
        )
      : {};
  const tag = (node: ts.Node) =>
    ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node) ? node.tagName.getText() : "";

  it("keeps the hint of a field with one line so short that it is whole on a small phone with letters of 200 %", () => {
    // Measured: 214 px of room, and letters of 30 px.
    const most = { ar: 19, en: 14 };
    let hints = 0;
    const cut = everywhere((node) => {
      const { placeholder, className } = attributes(node);
      if (!placeholder || !(/^(input|NamedField)$/.test(tag(node)) || className === '"cc-ask-field"')) return undefined;
      const long = [...placeholder.matchAll(/(?:"|\barabic`)([^"`$]+)["`]/g)].map(([, text]) => text!).filter((text) => {
        hints += 1;
        const isAr = /\p{Script=Arabic}/u.test(text);
        return text.replace(/\p{M}/gu, "").length > most[isAr ? "ar" : "en"];
      });
      return long.length > 0 ? long.join(" / ") : undefined;
    });
    expect(cut).toEqual([]);
    expect(hints).toBeGreaterThan(20);
  });

  it("a title stands at the side where the page begins, also when its first word makes it run the other way", () => {
    // jsdom lays nothing out, so this asks whether the rule of app.css meets every title that has a direction of its own.
    const look = parseCss(fs.readFileSync(path.join(root, "app.css"), "utf8"));
    const rules = look.filter((rule) => {
      const sides = rule.decls.filter((d) => d.prop === "text-align").map((d) => d.value);
      // Chrome knows only the one, Firefox only the other.
      return sides.includes("-webkit-match-parent") && sides.includes("match-parent");
    });
    /** The names in the rules that have this line in them. */
    const named = (line: string) => new Set(look.filter((rule) => rule.decls.some((d) => `${d.prop}: ${d.value}`.startsWith(line))).flatMap((rule) => rule.selector.match(/\.cc-[\w-]+/g) ?? []).map((name) => name.slice(1)));
    const oneLine = new Set([...named("text-overflow: ellipsis")].filter((name) => look.some((rule) => rule.selector === `.${name}` && rule.decls.some((d) => d.prop === "text-overflow"))));
    const someLines = named("-webkit-line-clamp");
    const roomForDots = named("margin-inline-end: -1em");
    const drawn = (node: ts.Node) => {
      const { className = "" } = attributes(node);
      const element = document.createElement(tag(node));
      element.className = className.match(/cc-[\w-]+/g)?.join(" ") ?? "";
      return element;
    };
    let titles = 0;
    const left = everywhere((node) => {
      const { dir = "" } = attributes(node);
      if (!/^(h[1-6]|strong|span)$/.test(tag(node)) || !/resolveTextDir|detectFirstWordDir|"auto"/.test(dir)) return undefined;
      titles += 1;
      const title = drawn(node);
      title.dir = "ltr";
      const around = ts.findAncestor(ts.isJsxOpeningElement(node) ? node.parent.parent : node.parent, ts.isJsxElement);
      if (around && /^[a-z]/.test(tag(around.openingElement))) drawn(around.openingElement).append(title);
      if (!rules.some((rule) => title.matches(rule.selector))) return `${title.outerHTML} stands at the side of its first word`;
      const names = [...title.classList];
      if (names.some((name) => oneLine.has(name))) return `${title.outerHTML} is cut in the middle when it has words of both languages: -webkit-line-clamp: 1`;
      const isCut = names.some((name) => someLines.has(name)) && !names.includes("cc-row-whole");
      return isCut && !names.some((name) => roomForDots.has(name)) ? `${title.outerHTML} loses its dots` : undefined;
    });
    expect(left).toEqual([]);
    expect(titles).toBeGreaterThan(30);
  });

  it("lets no text field grow past its limit without saying so", () => {
    const notes = new Set<string>();
    everywhere((node, at) => {
      if (tag(node) !== "LimitNote") return undefined;
      const { value, max } = attributes(node);
      notes.add(`${at.split(":")[0]} ${value} ${max}`);
      return undefined;
    });
    const wrong = everywhere((node, at) => {
      if (!/^(input|textarea)$/.test(tag(node))) return undefined;
      const { type = '"text"', value, maxLength, inputMode } = attributes(node);
      if (tag(node) === "input" && !/"(text|url|email)"/.test(type)) return undefined;
      // Several links at once: each line has its own limit, and the answer of the server says which one is too long.
      if (value === "{linkUrls}") return undefined;
      // A number is not cut short: the field says between which numbers it has to be.
      if (inputMode === '"numeric"') return undefined;
      if (!maxLength) return `${value} has no limit`;
      return notes.has(`${at.split(":")[0]} ${value} ${maxLength}`) ? undefined : `${value} does not say when it is full`;
    });
    expect(wrong).toEqual([]);
    expect(notes.size).toBeGreaterThan(15);
  });

  it("shows every message in the direction of its words", () => {
    const error = vi.spyOn(toast, "error").mockReturnValue("id");
    say.error("Not saved. Please try again.");
    say.error("لم يُحفظ. حاول مرة أخرى.", { id: "goal", style: { opacity: 1 } });
    expect(error.mock.calls).toEqual([["Not saved. Please try again."], ["لم يُحفظ. حاول مرة أخرى.", { id: "goal", style: { opacity: 1, direction: "rtl" } }]]);
    const past = everywhere((node, at) =>
      ts.isImportDeclaration(node) && node.moduleSpecifier.getText() === '"sonner"' && !at.startsWith("src/app/toast.ts") ? "sends its messages past it" : undefined,
    );
    expect(past).toEqual([]);
  });
});
