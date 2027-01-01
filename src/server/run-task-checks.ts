import path from "node:path";
import type { CommandReceiptEntry } from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import { withOwnTemp } from "./check-temp";
import type { ExecutiveCenterDb } from "./db";
import { readHead } from "./git";
import { hasDartPackages, lendDartPackages, lendPackages } from "./lent-packages";
import { foundNoTests, hasRun, MOST_COMMAND_CHARS, newTypeErrors, tellingPart, type TaskCheck } from "./task-checks";
import type { HarnessRunResult, runProjectVerificationHarness } from "./verification-harness";

/** All checks of one task together. The reviewer waits for them, and what takes longer has no result. */
const ALL_CHECKS_MS = 6 * 60_000;
const SHORTEST_CHECK_MS = 15_000;
/** What a line of the receipt holds of an output. */
const TOLD_CHARS = 560;

type Verdict = "passed" | "failed" | "failed_before" | "none";
type Outcome = { verdict: Verdict; entry: CommandReceiptEntry; why?: string; passedForAgent?: boolean };

export type TaskCheckRun = {
  /** What did not pass because of this task stands last. */
  results: CommandReceiptEntry[];
  /** Null when no check came to a result that says something about this task. */
  passed: boolean | null;
  summary: string;
  /** The plugin restarted: a later run is worth it. */
  stopped: boolean;
};

export type TaskCheckPlace = {
  root: string;
  /** The project's own folder, when the task has a worktree beside it. It shows what was wrong before the task. */
  source: string | null;
  signal?: AbortSignal;
  env?: Record<string, string>;
  /** What its agent ran itself, with success. */
  passedBefore?: readonly string[];
  run: typeof runProjectVerificationHarness;
};

/** How a type check ends in the project's own folder. It stays the same until something is merged. */
const typesBefore = new BoundedMap<string, HarnessRunResult>(20, 60 * 60_000);

async function runOne(
  db: ExecutiveCenterDb,
  { root, source, signal, env, run }: TaskCheckPlace,
  check: TaskCheck,
  timeoutMs: number,
): Promise<HarnessRunResult> {
  const folder = path.join(root, check.folder);
  const isDart = /^(?:dart|flutter) /.test(check.command);
  const giveBack = source ? (isDart ? lendDartPackages : lendPackages.bind(null, db))({ root, folder, source }) : null;
  try {
    if (isDart && !hasDartPackages(folder)) {
      const why = "its packages are not installed in this checkout.";
      return { ran: false, passed: false, results: [{ command: check.command, exitCode: null, durationMs: 0, source: "harness", outputTail: why }], summary: why, failureOutput: "" };
    }
    const endsAt = Date.now() + timeoutMs;
    let result: HarnessRunResult | null = null;
    for (const command of [check.command, ...check.otherwise]) {
      result = await run(folder, [command], {
        timeoutMs: Math.max(SHORTEST_CHECK_MS, endsAt - Date.now()),
        signal,
        env,
        mostCommandChars: MOST_COMMAND_CHARS,
        wholeOutput: true,
      });
      if (!foundNoTests(result.output ?? "")) break;
    }
    return result!;
  } finally {
    giveBack?.();
  }
}

/** The same check without this task, where the project's own folder can show it. */
async function runBefore(db: ExecutiveCenterDb, place: TaskCheckPlace, check: TaskCheck): Promise<HarnessRunResult | null> {
  const { source } = place;
  if (!source) return null;
  const head = check.kind === "types" ? readHead(source) : null;
  const key = head && `${source}\n${head}\n${check.folder}\n${check.command}`;
  const known = key && typesBefore.get(key);
  if (known) return known;
  const before = await runOne(db, { ...place, root: source, source: null }, check, ALL_CHECKS_MS / 2);
  if (key && before.ran) typesBefore.set(key, before);
  return before;
}

async function judge(db: ExecutiveCenterDb, place: TaskCheckPlace, check: TaskCheck, result: HarnessRunResult): Promise<Outcome> {
  const last = result.results.at(-1);
  const name = check.folder ? `${last?.command ?? check.command} (in ${check.folder})` : (last?.command ?? check.command);
  const entry: CommandReceiptEntry = {
    command: name.slice(0, 400),
    exitCode: last?.exitCode ?? null,
    durationMs: last?.durationMs ?? null,
    source: "harness",
  };
  const none = (why: string): Outcome => ({ verdict: "none", why, entry: { ...entry, exitCode: null, outputTail: why.slice(0, TOLD_CHARS) } });
  if (!result.ran) return none(last?.outputTail ?? result.summary);
  if (result.passed) return { verdict: "passed", entry };
  const output = result.output ?? result.failureOutput;
  if (foundNoTests(output)) return none("the runner of the project does not know these files as tests.");
  if (/No module named pytest/.test(output)) return none("a tool it needs is not available here.");
  const lacking = result.missingPackages ?? packagesNotFound(output);
  if (lacking.length > 0) return none(`not installed here: ${lacking.slice(0, 5).join(", ")}.`);
  // The same test: either its agent changed something after that, or has put away what the test needs.
  const tests = check.kind === "tests" ? check.command.split(" ").filter((part) => /\.\w+$/.test(part)) : [];
  const passedForAgent = tests.length > 0 && tests.every((test) => hasRun(place.passedBefore ?? [], path.posix.join(check.folder, test)));
  const failed = (text: string): Outcome => ({ verdict: "failed", passedForAgent, entry: { ...entry, outputTail: tellingPart(text, TOLD_CHARS) } });
  const before = await runBefore(db, place, check);
  if (!before?.ran || before.passed || foundNoTests(before.output ?? "")) return failed(output);
  const added = check.kind === "types" ? newTypeErrors(output, before.output ?? "") : null;
  if (added && added.length > 0) return failed(added.join("\n"));
  return { verdict: "failed_before", entry: { ...entry, outputTail: tellingPart(output, TOLD_CHARS) } };
}

/** Packages that a check could not load. A file of the project that is missing is a fault, also under a short name like `@/`. */
export function packagesNotFound(output: string): string[] {
  const named = [...output.matchAll(/(?:Cannot find (?:module|package)|Failed to resolve import) ['"]([^'"\n]+)['"]/g)].map((m) => m[1]!);
  const packages = named.filter((name) => /^(?:@[\w.-]+\/)?[a-z\d][\w.-]*(?:\/|$)/i.test(name) && !/^[A-Za-z]:|^(?:src|app|lib|test|tests)\//.test(name));
  return [...new Set(packages.map((name) => name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/")))];
}

const ORDER: readonly Verdict[] = ["passed", "none", "failed_before", "failed"];

/** Runs what `planTaskChecks` found, one after the other, and tells a fault of this task from what was there before. */
export function runTaskChecks(db: ExecutiveCenterDb, checks: readonly TaskCheck[], place: TaskCheckPlace): Promise<TaskCheckRun> {
  return withOwnTemp(db, (env) => runAll(db, checks, { ...place, env }));
}

async function runAll(db: ExecutiveCenterDb, checks: readonly TaskCheck[], place: TaskCheckPlace): Promise<TaskCheckRun> {
  const endsAt = Date.now() + ALL_CHECKS_MS;
  const outcomes: Outcome[] = [];
  let stopped = false;
  for (const check of checks) {
    const left = endsAt - Date.now();
    if (left < SHORTEST_CHECK_MS || stopped) {
      const why = stopped ? "stopped before it began." : "no time was left for it.";
      outcomes.push({ verdict: "none", why, entry: { command: check.command.slice(0, 400), exitCode: null, durationMs: 0, source: "harness", outputTail: why } });
      continue;
    }
    const result = await runOne(db, place, check, left);
    stopped = result.stopped === true;
    outcomes.push(await judge(db, place, check, result));
  }
  outcomes.sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict));
  const of = (verdict: Verdict) => outcomes.filter((o) => o.verdict === verdict);
  const names = (list: readonly Outcome[]) => list.map((o) => o.entry.command.slice(0, 110)).join("; ");
  const summary = [
    of("failed").length > 0 ? `Failed: ${names(of("failed"))}.` : "",
    of("failed").some((o) => o.passedForAgent) ? `Ended with exit code 0 when the worker ran it: ${names(of("failed").filter((o) => o.passedForAgent))}.` : "",
    of("passed").length > 0 ? `${of("passed").length} check(s) of this task passed.` : "",
    of("failed_before").length > 0 ? `Fails in the project without this task too, so it is no fault of this work: ${names(of("failed_before"))}.` : "",
    of("none").length > 0 ? `Not verified: ${of("none").map((o) => `${o.entry.command.slice(0, 90)} (${o.why})`).join("; ")}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    results: outcomes.map((o) => o.entry),
    passed: of("failed").length > 0 ? false : of("passed").length > 0 ? true : null,
    summary: summary.slice(0, 600),
    stopped,
  };
}
