// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeLeftTemp, withOwnTemp } from "../src/server/check-temp";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import { lendDartPackages, lendPackages, takeBackLentPackages } from "../src/server/lent-packages";
import { toRepeat } from "../src/server/repeat-runs";
import { packagesNotFound, runTaskChecks } from "../src/server/run-task-checks";
import { newTypeErrors, planTaskChecks, tellingPart } from "../src/server/task-checks";
import { parseSafeVerifyCommand, runProjectVerificationHarness } from "../src/server/verification-harness";
import { describeCheckResult } from "../src/shared/ui-model";
import { git } from "./merge-train-fixture";

// Every check starts real programs, which can take many seconds on a busy machine.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

let root = "";
const write = (file: string, text: string | object) => {
  const place = path.join(root, file);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  fs.writeFileSync(place, typeof text === "string" ? text : JSON.stringify(text));
  return place;
};
const plan = (changed: string[], more: { owned?: string[]; onlyIfRan?: string[] | null; at?: string } = {}) =>
  planTaskChecks({ root: path.join(root, more.at ?? ""), changed, owned: more.owned ?? [], onlyIfRan: more.onlyIfRan ?? null }).map((c) => `${c.folder}> ${c.command}`);
const NODE_TEST = 'import test from "node:test";\n';

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-task-checks-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("which checks belong to a task", () => {
  it("takes the test of a changed file from the app it belongs to, not from the root", () => {
    write("package.json", { name: "whole" });
    write("web/package.json", { scripts: { typecheck: "tsc -p ." }, devDependencies: { vitest: "4", typescript: "5" } });
    write("web/tsconfig.json", {});
    write("web/src/price.ts", "export const price = 1;\n");
    write("web/src/price.test.ts", 'import { it } from "vitest";\n');
    write("web/src/other.test.ts", 'import { it } from "vitest";\n');

    expect(plan(["web/src/price.ts"])).toEqual(["web> npm run typecheck", "web> npx --no-install vitest run src/price.test.ts"]);
    // The tests in its own folder count too, also when it has not touched them.
    expect(plan([], { owned: ["web/src/**"] })).toEqual(["web> npx --no-install vitest run src/other.test.ts src/price.test.ts"]);
  });

  it("knows tests for Node, Flutter and Python, and the scripts with another configuration", () => {
    write("tools/count_test.mjs", NODE_TEST);
    write("app/pubspec.yaml", "dependencies:\n  flutter:\n    sdk: flutter\n");
    write("app/lib/a/b.dart", "");
    write("app/test/a/b_test.dart", "");
    write("scripts/test_sum.py", "import unittest\n");
    write("package.json", {
      scripts: { "test:functions": "vitest run --config vitest.functions.config.ts", "test:rules": "vitest run --config vitest.rules.config.ts" },
      devDependencies: { vitest: "4" },
    });
    write("src/f.test.ts", "");

    expect(plan(["tools/count_test.mjs"])).toEqual(["> node --test tools/count_test.mjs"]);
    expect(plan(["app/lib/a/b.dart"])).toEqual([
      "app> dart analyze --no-fatal-warnings lib/a/b.dart",
      "app> flutter test --no-pub test/a/b_test.dart",
    ]);
    expect(plan(["scripts/test_sum.py"])).toEqual(["scripts> python -m unittest test_sum.py"]);
    expect(planTaskChecks({ root, changed: ["src/f.test.ts"], owned: [], onlyIfRan: null })[0]!.otherwise).toEqual([
      "npm run test:functions -- src/f.test.ts",
    ]);
  });

  it("leaves out what needs a device or a service, what tools have made, and files that are gone", () => {
    write("package.json", { devDependencies: { vitest: "4" } });
    write("a.test.ts", 'import { initializeTestEnvironment } from "@firebase/rules-unit-testing";\n');
    write("b.test.ts", 'import { test } from "@playwright/test";\n');
    write("c.test.ts", "const host = process.env.FIRESTORE_EMULATOR_HOST;\n");
    write("dist/d.test.ts", "");
    write("e2e/e.test.ts", "");
    write("two words.test.ts", "");
    // Only names the service: this test runs without it.
    write("f.test.ts", 'vi.stubEnv("FIRESTORE_EMULATOR_HOST", "x");\n');

    expect(plan(["a.test.ts", "b.test.ts", "c.test.ts", "dist/d.test.ts", "e2e/e.test.ts", "two words.test.ts", "gone.test.ts", "../out.test.ts", "f.test.ts"])).toEqual([
      "> npx --no-install vitest run f.test.ts",
    ]);
  });

  it("repeats in the project's own folder only what the agent already ran there", () => {
    write("a_test.mjs", NODE_TEST);
    write("b_test.mjs", NODE_TEST);
    expect(plan(["a_test.mjs", "b_test.mjs"], { onlyIfRan: ["node --test b_test.mjs"] })).toEqual(["> node --test b_test.mjs"]);

    for (const app of ["one", "two"]) write(`${app}/server/test_sum.py`, "import unittest\n");
    const onlyIfRan = ["cd C:\\x\\two\\server; python -m unittest test_sum", "ls one/server"];
    expect(plan(["one/server/test_sum.py", "two/server/test_sum.py"], { onlyIfRan })).toEqual(["two/server> python -m unittest test_sum.py"]);
  });

  it("lets Node run only files that are named inside the folder", () => {
    expect(parseSafeVerifyCommand("node --test a/b.test.mjs", "linux")).toEqual({ bin: "node", args: ["--test", "a/b.test.mjs"] });
    for (const refused of ["node a.js", "node --test", "node --test --import x a.mjs", "node --test ../a.mjs", "node --test C:/a.mjs", "node -e 1", "npx tsx run.ts"]) {
      expect(parseSafeVerifyCommand(refused), refused).toBeNull();
    }
    expect(parseSafeVerifyCommand(`node --test ${"a".repeat(300)}.mjs`)).toBeNull();
  });
});

describe("a failure counts only when this task caused it", () => {
  const db = () => new ExecutiveCenterDb(new Database(":memory:"));

  /** The project with its packages, and the worktree of a task without them, as Cloudroom makes it. */
  function makeProject(files: Record<string, string>): { source: string; work: string } {
    write("App/package.json", { type: "module", dependencies: { tiny: "1" } });
    write("App/.gitignore", "node_modules/\n");
    for (const [file, text] of Object.entries(files)) write(`App/${file}`, text);
    const source = path.join(root, "App");
    git(source, "init", "-q", "--template=", "-b", "main");
    git(source, "config", "user.email", "test@local.test");
    git(source, "config", "user.name", "Test");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "start");
    write("App/node_modules/tiny/package.json", { name: "tiny", type: "module", exports: "./index.js" });
    write("App/node_modules/tiny/index.js", "export const one = 1;\n");
    const work = path.join(root, "worktrees", "thr_1", "App");
    git(source, "worktree", "add", "-q", work, "-b", "task");
    return { source, work };
  }
  const run = (board: ExecutiveCenterDb, place: { source: string | null; work: string }, changed: string[]) =>
    runTaskChecks(board, planTaskChecks({ root: place.work, changed, owned: [], onlyIfRan: null }), {
      root: place.work,
      source: place.source,
      run: runProjectVerificationHarness,
    });
  const testOf = (check: string) => `import test from "node:test";\nimport assert from "node:assert";\nimport { one } from "tiny";\ntest("t", () => ${check});\n`;

  it("lends the packages for the run and takes only the links back", async () => {
    const { source, work } = makeProject({ "good.test.mjs": testOf("assert.equal(one, 1)") });
    const board = db();

    const result = await run(board, { source, work }, ["good.test.mjs"]);

    expect(result).toMatchObject({ passed: true, stopped: false });
    expect(result.results).toEqual([expect.objectContaining({ command: "node --test good.test.mjs", exitCode: 0, source: "harness" })]);
    expect(fs.readdirSync(path.join(root, "worktrees", "thr_1"))).toEqual(["App"]);
    expect(git(work, "status", "--short")).toBe("");
    expect(fs.readFileSync(path.join(source, "node_modules/tiny/index.js"), "utf8")).toContain("one = 1");
    expect(board.getMeta("lent_packages")).toBeNull();
  });

  it("tells a new fault from one that the project already had", async () => {
    const { source, work } = makeProject({ "old.test.mjs": testOf("assert.equal(one, 2)"), "new.test.mjs": testOf("assert.equal(one, 1)") });

    const old = await run(db(), { source, work }, ["old.test.mjs"]);
    expect(old).toMatchObject({ passed: null });
    expect(old.summary).toContain("Fails in the project without this task too");

    fs.writeFileSync(path.join(work, "new.test.mjs"), testOf("assert.equal(one, 5)"));
    const fresh = await run(db(), { source, work }, ["new.test.mjs"]);
    expect(fresh).toMatchObject({ passed: false });
    expect(fresh.summary).toMatch(/^Failed: node --test new\.test\.mjs/);
    expect(fresh.results.at(-1)!.outputTail).toMatch(/not ok|✖|expected/i);
  });

  it("gives no verdict where a package is missing everywhere", async () => {
    const { source, work } = makeProject({ "x.test.mjs": 'import test from "node:test";\nimport "not-there";\n' });
    const result = await run(db(), { source, work }, ["x.test.mjs"]);
    expect(result).toMatchObject({ passed: null });
    expect(result.summary).toContain("not installed here: not-there");
  });

  it("finds links again that a crash left behind, and never follows them", () => {
    const { source, work } = makeProject({ "a.txt": "a" });
    const board = db();
    // A cache that Vite made is no package.
    fs.mkdirSync(path.join(work, "node_modules", ".vite"), { recursive: true });
    expect(lendPackages(board, { root: work, folder: work, source })).toBeTypeOf("function");
    const lent = path.join(root, "worktrees", "thr_1", "node_modules");
    fs.mkdirSync(path.join(lent, ".vite-temp", "deep"), { recursive: true });
    fs.writeFileSync(path.join(lent, ".vite-temp", "deep", "x"), "");

    takeBackLentPackages(board, () => undefined);

    expect(fs.existsSync(lent)).toBe(false);
    expect(fs.existsSync(path.join(source, "node_modules/tiny/index.js"))).toBe(true);
    expect(board.getMeta("lent_packages")).toBeNull();
  });

  it("leaves a folder of that name alone that somebody else has made", () => {
    const { source, work } = makeProject({ "a.txt": "a" });
    const theirs = write("worktrees/thr_1/node_modules/theirs/index.js", "");
    const board = db();
    expect(lendPackages(board, { root: work, folder: work, source })).toBeNull();
    board.setMeta("lent_packages", JSON.stringify([path.dirname(path.dirname(theirs))]));
    takeBackLentPackages(board, () => undefined);
    expect(fs.existsSync(theirs)).toBe(true);
  });

  it("lends the package lists of Dart only when both apps need the same ones", () => {
    for (const app of ["main/app", "work/app"]) for (const name of ["pubspec.yaml", "pubspec.lock"]) write(`${app}/${name}`, name);
    write("main/app/.dart_tool/package_config.json", "{}");
    write("main/app/.dart_tool/package_graph.json", "{}");
    const places = { root: path.join(root, "work"), folder: path.join(root, "work/app"), source: path.join(root, "main") };
    const made = path.join(root, "work/app/.dart_tool");

    const giveBack = lendDartPackages(places)!;
    expect(fs.readdirSync(made).sort()).toEqual(["package_config.json", "package_graph.json"]);
    giveBack();
    expect(fs.readdirSync(made)).toEqual([]);
    expect(fs.readdirSync(path.join(root, "main/app/.dart_tool"))).toHaveLength(2);

    write("work/app/pubspec.lock", "another version");
    expect(lendDartPackages(places)).toBeNull();
  });

  it("removes what a check left in the temporary folder, also after a crash", async () => {
    const leaves = 'import fs from "node:fs"; import os from "node:os"; import path from "node:path";\n';
    const { source, work } = makeProject({ "t.test.mjs": `${leaves}${testOf("fs.writeFileSync(path.join(process.cwd(), 'where.txt'), fs.mkdtempSync(path.join(os.tmpdir(), 'left-')))")}` });
    expect(await run(db(), { source, work }, ["t.test.mjs"])).toMatchObject({ passed: true });
    const left = fs.readFileSync(path.join(work, "where.txt"), "utf8");
    expect(path.basename(path.dirname(left))).toMatch(/^executive-center-check-/);
    expect(fs.existsSync(path.dirname(left))).toBe(false);

    const board = db();
    let folder = "";
    let known = "";
    await withOwnTemp(board, async ({ TEMP }) => {
      folder = TEMP!;
      known = board.getMeta("check_temp")!;
    });
    expect(board.getMeta("check_temp")).toBe("");
    fs.mkdirSync(folder);
    board.setMeta("check_temp", JSON.stringify([...JSON.parse(known), root]));
    await removeLeftTemp(board);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it("compares type errors without their line numbers", () => {
    const before = "src/a.ts(10,2): error TS2322: Type A.\n";
    expect(newTypeErrors("src/a.ts(14,2): error TS2322: Type A.\n", before)).toEqual([]);
    expect(newTypeErrors("src/a.ts(14,2): error TS2322: Type A.\nsrc/b.ts(1,1): error TS1005: Type B.\n", before)).toEqual(["src/b.ts(1,1): error TS1005: Type B."]);
    expect(newTypeErrors("it broke", before)).toBeNull();
    expect(packagesNotFound("Error: Cannot find package '@scope/kit/deep' imported\nCannot find module './gone.js'\nCannot find module '@/shared'")).toEqual(["@scope/kit"]);
    expect(tellingPart(`${"ok\n".repeat(400)}AssertionError: expected 1 to be 2\n${"ok\n".repeat(400)}`, 100)).toBe("AssertionError: expected 1 to be 2");
  });

  it("keeps the reason that a test printed before it failed", () => {
    // From a real review: the folder that the test needs was tidied away by its own agent two minutes before.
    const output = ["▶ local managed rooms", "start_room 212", "FileNotFoundError", "✖ local managed rooms (18291ms)", "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:", "1 !== 0", "expected: 0,"].join("\n");
    expect(tellingPart(output, 560).split("\n")).toEqual(expect.arrayContaining(["start_room 212", "FileNotFoundError", "expected: 0,"]));
    expect(tellingPart(output, 100)).toMatch(/^FileNotFoundError\n/);
    expect(tellingPart(output, 100).length).toBeLessThanOrEqual(100);
  });

  it("says when the worker's own run of the same test passed", async () => {
    write("one/a_test.mjs", `${NODE_TEST}import fs from "node:fs";\ntest("t", () => void fs.readFileSync("gone.txt"));\n`);
    const [check] = planTaskChecks({ root, changed: ["one/a_test.mjs"], owned: [], onlyIfRan: null });
    const place = { root, source: null, run: runProjectVerificationHarness };
    const known = await runTaskChecks(new ExecutiveCenterDb(new Database(":memory:")), [check!], { ...place, passedBefore: ["cd one; node --test a_test.mjs"] });
    expect(known).toMatchObject({ passed: false });
    expect(known.summary).toBe("Failed: node --test one/a_test.mjs. Ended with exit code 0 when the worker ran it: node --test one/a_test.mjs.");
    expect(known.results[0]!.outputTail).toContain("ENOENT");
    const other = await runTaskChecks(new ExecutiveCenterDb(new Database(":memory:")), [check!], { ...place, passedBefore: ["cd two; node --test a_test.mjs"] });
    expect(other.summary).toBe("Failed: node --test one/a_test.mjs.");
  });

  it("says in plain words whose checks they were", () => {
    const passed = { command: "node --test a.mjs", exitCode: 0, durationMs: 1, source: "harness" as const };
    expect(describeCheckResult({ commands: [passed], harnessPassed: true }, false, false)).toBe("The checks that the board ran on this work passed: 1.");
    expect(describeCheckResult({ commands: [{ ...passed, exitCode: 1 }], harnessPassed: null }, false, false)).toContain("without this work either");
    expect(describeCheckResult({ commands: [passed], harnessPassed: true }, true, true)).toBe("نجحت كل فحوص المشروع: 1.");
  });
});

describe("the reviewer and the checks", () => {
  /** A task in a project whose only folder is `root`, and a reviewer that gives these answers one after the other. */
  function makeReview(answers: Array<Record<string, unknown>>, ownChecks: string[] = []) {
    const board = new ExecutiveCenterDb(new Database(":memory:"));
    board.syncProjects([{ id: "proj_a", name: "Alpha", gitRemoteUrl: null }]);
    board.updateProjectProfile({ projectId: "proj_a", sourcePath: root, verifyCommands: ownChecks });
    const made = board.createTask({ projectId: "proj_a", title: "Count the words", ownedPaths: ["a_test.mjs"] });
    const task = board.updateTask(made.id, { stage: "review", activeThreadId: "thr_1" }, "owner");
    board.addEvidence({ taskId: task.id, kind: "report", summary: "The words are counted." });
    const prompts: string[] = [];
    const ran = { type: "item/completed", data: { item: { type: "commandExecution", command: "node --test a_test.mjs", exitCode: null, status: "completed" } } };
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sdk: { threads: { events: { list: async () => [ran] }, get: async () => ({ id: "thr_1", environmentId: null }) } },
      experimental_aiServices: {
        complete: async ({ prompt }: { prompt: string }) => {
          prompts.push(prompt);
          return { confidence: 90, summary: "Judged.", gaps: [], missingRuns: [], ...answers[prompts.length - 1] };
        },
      },
    };
    return { board, task, prompts, review: () => evaluateTaskWithCritic(room as never, board, board.getTask(task.id)!) };
  }

  it("shows a check that the server chose to the reviewer instead of sending the work back by itself", async () => {
    write("a_test.mjs", `${NODE_TEST}test("t", () => { throw new Error("three words, not two"); });\n`);
    const { board, task, prompts, review } = makeReview([{ verdict: "revise", gaps: ["It counts wrong"] }]);

    expect(await review()).toMatchObject({ verdict: "revise", gaps: ["It counts wrong"] });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("three words, not two");
    expect(prompts[0]).toContain("The server chose the project checks above itself");
    expect(board.getTask(task.id)!.lastExecutionReceipt).toMatchObject({ harnessPassed: false });
  });

  it("still decides at once by a check that the owner chose", async () => {
    write("a_test.mjs", `${NODE_TEST}test("t", () => { throw new Error("no"); });\n`);
    const { prompts, review } = makeReview([], ["node --test a_test.mjs"]);
    expect(await review()).toMatchObject({ verdict: "revise", deterministicFailed: true });
    expect(prompts).toHaveLength(0);
  });

  it("runs a check itself whose result alone is missing, and asks once more", async () => {
    write("a_test.mjs", `${NODE_TEST}test("t", () => {});\n`);
    const { prompts, review } = makeReview([{ verdict: "revise", gaps: ["No exit code"], missingRuns: ["node --test a_test.mjs"] }, { verdict: "pass" }]);

    expect(await review()).toMatchObject({ verdict: "pass" });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("exit=0 node --test a_test.mjs");
  });

  it("keeps the first verdict when the command may not be repeated", async () => {
    write("a_test.mjs", `${NODE_TEST}test("t", () => {});\n`);
    const { prompts, review } = makeReview([{ verdict: "revise", gaps: ["Not released"], missingRuns: ["npm run deploy", "node --test other_test.mjs"] }]);
    expect(await review()).toMatchObject({ verdict: "revise", gaps: ["Not released"] });
    expect(prompts).toHaveLength(1);
  });

  it("repeats only commands that look at the work", () => {
    expect(toRepeat("cd functions && npm run lint")).toMatchObject({ folder: "functions", command: "npm run lint", kind: "types" });
    expect(toRepeat("npx vitest run a.test.ts")).toMatchObject({ folder: "", command: "npx --no-install vitest run a.test.ts", kind: "tests" });
    for (const refused of [
      "npm run deploy", "npm run test:e2e", "npm run lint:fix", "npx eslint . --fix", "npx vitest run -u", "npm run build", "dart format .", "flutter build apk",
      "npm run test:live", "cd .. && npm test", "cd C:/x && npm test", "npm test && npm run deploy", "git push", "node --test",
    ]) {
      expect(toRepeat(refused), refused).toBeNull();
    }
  });
});
