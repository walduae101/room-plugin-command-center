import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutionReceipt, TaskItem } from "../shared/model";
import type { CommandReceiptEntry } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { runTaskChecks } from "./run-task-checks";
import type { TaskCheck } from "./task-checks";
import { parseSafeVerifyCommand, resolveCheckPlace } from "./verification-harness";

/**
 * A command that was stopped, or whose end nobody recorded, is no fault in the work. The server runs it itself, so no
 * agent has to begin a whole round for a missing number.
 */

const MOST_REPEATS = 3;

/** They only look at the work. What builds, writes or formats files is not among them. */
const ONLY_CHECKS = [
  /^(?:npm|pnpm|yarn)(?: --prefix[= ]\S+)? test(?: |$)/,
  /^(?:npm|pnpm|yarn)(?: --prefix[= ]\S+)? run (?:tests?|check|lint|types?|typecheck|type-check|tsc|verify|analy[sz]e|validate)(?:[:._-][\w:.-]*)?(?: |$)/,
  /^npx (?:--no-install )?(?:tsc|vitest|jest|eslint|tsx)(?: |$)/,
  /^(?:node --test|tsc|vitest|jest|pytest|python3? -m (?:pytest|unittest)|(?:flutter|dart) (?:test|analyze)|cargo (?:test|check|clippy)|go (?:test|vet)|dotnet test|(?:gradlew?|mvn) (?:test|check|verify))(?: |$)/,
];
/** It reaches beyond the folder, needs a device, never ends, or changes files. */
const REACHES_FURTHER =
  /(?:^|[\s:._-])(?:deploy|publish|release|upload|prod|production|live|migrate|seed|push|e2e|emulators?|devices?|fix|write|update|watch|u)(?=$|[\s:._=-])/i;

/** The command as the server would repeat it, with the folder it was started in, or null when it must not. */
export function toRepeat(command: string): TaskCheck | null {
  const [, into = "", own] = /^(?:cd ([\w@+./\\-]+) ?(?:&&|;) ?)?(.+)$/.exec(command.trim().replace(/\s+/g, " ")) ?? [];
  if (!own || path.isAbsolute(into) || path.win32.isAbsolute(into) || into.split(/[\\/]/).includes("..")) return null;
  if (!ONLY_CHECKS.some((known) => known.test(own)) || REACHES_FURTHER.test(own) || !parseSafeVerifyCommand(own)) return null;
  return {
    folder: into.replace(/\\/g, "/").replace(/^\.\/?|\/$/g, ""),
    // Without it npx would load a package that the project does not have.
    command: own.replace(/^npx (?!--no-install )/, "npx --no-install "),
    kind: /(?:^|[\s:])(?:tsc|lint|typecheck|type-check|types?|analyze)(?=$|[\s:])/.test(own) ? "types" : "tests",
    otherwise: [],
  };
}

/** Runs the commands whose result alone is missing. Null when none of them may be repeated here. */
export async function repeatRuns(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  commands: readonly string[],
  receipt: ExecutionReceipt,
): Promise<{ results: CommandReceiptEntry[]; summary: string; passed: boolean | null } | null> {
  const wanted = new Map(commands.flatMap((command) => {
    const check = toRepeat(command);
    return check ? [[`${check.folder}> ${check.command}`, { check, command: command.trim() }] as const] : [];
  }));
  const place = wanted.size > 0 ? await resolveCheckPlace(room, db, task) : null;
  if (!place) return null;
  const checks = [...wanted.values()]
    // In the project's own folder only what already ran there.
    .filter(({ command }) => !place.isProjectFolder || receipt.commands.some((c) => c.command.includes(command)))
    .map(({ check }) => check)
    .slice(0, MOST_REPEATS);
  if (checks.length === 0) return null;
  const run = await runTaskChecks(db, checks, place);
  return run.stopped ? null : run;
}
