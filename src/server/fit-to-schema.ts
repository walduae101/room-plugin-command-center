import type { ExperimentalPluginRpcHandlerContext, RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { z } from "zod";
import type { Press } from "../shared/press-order";
import { guardPresses } from "./press-guard";
import { redactSensitiveText } from "./redaction";
import { READ_RPCS, rpcContract } from "./rpc-contract";

type Place = PropertyKey[];
type Container = Record<PropertyKey, unknown>;
type Issue = {
  code?: string;
  path: Place;
  message: string;
  keys?: string[];
  maximum?: unknown;
  minimum?: unknown;
};

/** Half an identifier, address, command or setting is a different one, so these are never cut. */
const NEVER_CUT =
  /^(id|model|slug|url|href|path|paths|branchName|dependsOn|priorityOrder|verifyCommands|effort)$|(Id|Ids|Url|Sha|Ref|Path|Paths|Files|Model|Mode|Level|Effort|Efforts)$/;
const MAX_ROUNDS = 30;
const LEFT_OUT = Symbol("left out");

/**
 * The host refuses a whole answer when one value does not fit its schema, and does not say which
 * one. This keeps the rest: long text and lists are cut to the schema's own limit, numbers are
 * limited, any other bad field is cleared, and a list item that needs that field is left out.
 * The input is never changed; it is returned as it is when everything fits, and when it cannot be
 * repaired, so that the host names the real cause.
 */
export function fitToSchema<T>(
  schema: z.ZodType,
  value: T,
  onRepair?: (repair: string) => void,
): T {
  let result = check(schema, value);
  if (result.issues.length === 0) return value;
  const root = { value: structuredClone(value) as unknown };
  let changed = true;
  for (let round = 0; round < MAX_ROUNDS && changed && result.issues.length > 0; round += 1) {
    changed = false;
    // Lists change only after all repairs of a round, so the positions in the issues stay right.
    const lists = new Map<unknown[], number>();
    for (const issue of result.issues) {
      onRepair?.(`${describePlace(root.value, issue.path)}: ${issue.message}`);
      if (repair(root, ["value", ...issue.path], issue, lists, round === 0)) changed = true;
    }
    for (const [list, limit] of lists) {
      list.splice(0, list.length, ...list.filter((item) => item !== LEFT_OUT).slice(0, limit));
    }
    result = check(schema, root.value);
  }
  // The parsed value has the default of every cleared field. Nothing fills those in for a live update.
  return result.issues.length === 0 ? (result.data as T) : value;
}

/** What the host will not take: what the schema refuses, and a field that is there but `undefined`. */
function check(schema: z.ZodType, value: unknown): { issues: Issue[]; data?: unknown } {
  const result = schema.safeParse(value);
  return result.success
    ? { issues: undefinedFields(result.data), data: result.data }
    : { issues: result.error.issues as unknown as Issue[] };
}

function undefinedFields(node: unknown, place: Place = [], found: Issue[] = []): Issue[] {
  if (!node || typeof node !== "object") return found;
  for (const key of Array.isArray(node) ? node.keys() : Object.keys(node)) {
    const child = (node as Container)[key];
    place.push(key);
    if (child === undefined) found.push({ code: "undefined", path: [...place], message: "Field is undefined" });
    else undefinedFields(child, place, found);
    place.pop();
  }
  return found;
}

function repair(
  root: object,
  place: Place,
  issue: Issue,
  lists: Map<unknown[], number>,
  firstRound = false,
): boolean {
  const key = place[place.length - 1]!;
  const parent = readPlace(root, place.slice(0, -1)) as Container | undefined;
  // An earlier repair of this round already took the surrounding item out.
  if (!parent || typeof parent !== "object") return true;
  const current = parent[key];

  if (issue.code === "unrecognized_keys" && current && typeof current === "object") {
    for (const extra of issue.keys ?? []) delete (current as Container)[extra];
    return true;
  }
  const tooBig = issue.code === "too_big";
  const limit = Number(tooBig ? issue.maximum : issue.minimum);
  if ((tooBig || issue.code === "too_small") && Number.isFinite(limit)) {
    if (typeof current === "number") {
      parent[key] = limit;
      return true;
    }
    if (tooBig && Array.isArray(current)) {
      lists.set(current, limit);
      return true;
    }
    if (tooBig && typeof current === "string" && !isIdentifier(place)) {
      parent[key] = current.slice(0, limit);
      return true;
    }
  }
  if (Array.isArray(parent)) {
    parent[Number(key)] = LEFT_OUT;
    if (!lists.has(parent)) lists.set(parent, Infinity);
  } else if (issue.code === "undefined" || (current !== undefined && (current !== null || firstRound))) {
    // A null of the first round was sent; the field may still be one that can be missing. A later null was set below.
    delete parent[key];
  } else if (current === undefined && place.length > 1) {
    parent[key] = null;
  } else {
    // Neither missing nor empty is allowed here, so the thing that holds the field cannot stay.
    return place.length > 2 && repair(root, place.slice(0, -1), { path: [], message: "" }, lists);
  }
  return true;
}

function isIdentifier(place: Place): boolean {
  const name = [...place].reverse().find((part) => typeof part === "string");
  return NEVER_CUT.test(String(name));
}

function readPlace(from: unknown, place: Place): unknown {
  return place.reduce<unknown>(
    (at, key) => (at && typeof at === "object" ? (at as Container)[key] : undefined),
    from,
  );
}

/** "snapshot.tasks[task_ab12].title" instead of a position that changes with every answer. */
function describePlace(value: unknown, place: Place): string {
  let at = value;
  let text = "";
  for (const key of place) {
    at = at && typeof at === "object" ? (at as Container)[key] : undefined;
    if (typeof key === "number") {
      const row = at as { id?: unknown; projectId?: unknown; providerId?: unknown } | undefined;
      const name = row?.id ?? row?.projectId ?? row?.providerId;
      text += `[${typeof name === "string" ? name.slice(0, 60) : "*"}]`;
    } else {
      text += `${text ? "." : ""}${String(key)}`;
    }
  }
  return text || "answer";
}

/** An error with words for the owner (`ownerMessage`) reaches the screen in his language, without the technical part. */
function inOwnerWords(room: RoomPluginApi, err: unknown, locale: "ar" | "en"): unknown {
  const said = (err as { ownerMessage?: { ar?: unknown; en?: unknown } } | null)?.ownerMessage?.[locale];
  if (typeof said !== "string") return err;
  room.log.warn(redactSensitiveText(String(err)).slice(0, 600));
  return new Error(said, { cause: err });
}

const reported = new Set<string>();
const MAX_REPORTED = 500;

/**
 * Checks an RPC result against its output schema and returns a log line naming the first 5
 * failing paths and Zod codes only (never values, which may hold user data). Null when valid.
 */
export function describeRpcOutputIssues(name: keyof typeof rpcContract, value: unknown): string | null {
  const { issues } = check(rpcContract[name].output, value);
  if (issues.length === 0) return null;
  // Zod includes data-derived record keys in the path alongside fixed schema fields.
  const records = new Set(["costSummaryByProject", "checklist", "parameters", "formValues"]);
  const parts = issues.slice(0, 5).map(({ path, code }) => {
    const fields = path.map((key, i) => records.has(String(path[i - 1])) ? "*" : String(key));
    return `${fields.join(".") || "(root)"} [${code}]`;
  });
  return `rpc output validation failed for ${String(name)}: ${issues.length} issue(s); first ${parts.length}: ${parts.join(", ")}`;
}

/**
 * Something the plugin sends that did not fit is a defect: it is logged as an error, and each repaired
 * place once, with its path and row.
 */
function fitAndReport<T>(room: RoomPluginApi, name: keyof typeof rpcContract, value: T): T {
  const newRepairs: string[] = [];
  const fitted = fitToSchema<T>(rpcContract[name].output, value, (repair) => {
    if (reported.has(repair) || reported.size >= MAX_REPORTED) return;
    reported.add(repair);
    newRepairs.push(repair);
  });
  if (newRepairs.length > 0) {
    room.log.error(describeRpcOutputIssues(name, value) ?? `The ${name} answer did not fit its schema.`);
    for (const repair of newRepairs) {
      room.log.warn(`Repaired the ${name} answer: ${redactSensitiveText(repair)}`);
    }
  }
  return fitted;
}

/**
 * Registers RPC handlers whose answers fit the contract before the host checks them.
 *
 * Another plugin may call only what `READ_RPCS` lists. The host vouches for that kind of caller
 * and for no other: the app, the command line and an agent's shell all arrive as "client".
 *
 * A setting comes with the `press` of the owner. It ends here: no handler saves it together with the setting.
 */
export function registerFittedRpc(
  room: RoomPluginApi,
  locale: () => "ar" | "en" = () => "en",
): RoomPluginApi["rpc"]["register"] {
  const inOrder = guardPresses();
  return (contract, handlers, options) => {
    const fitted = Object.fromEntries(
      Object.entries(handlers).map(([name, handler]) => [
        name,
        async (...args: unknown[]) => {
          const context = args[1] as ExperimentalPluginRpcHandlerContext | undefined;
          const caller = context?.experimental_caller;
          if (caller?.kind === "plugin" && !(READ_RPCS as readonly string[]).includes(name)) {
            room.log.warn(`Refused ${name} to the plugin ${caller.pluginId}.`);
            throw new Error(
              `${name} is reserved for the owner. Another plugin may only read, so nothing was changed.`,
            );
          }
          const { press, ...setting } = (args[0] ?? {}) as { press?: Press };
          if (press) {
            inOrder(press);
            args[0] = setting;
          }
          let answer: unknown;
          try {
            answer = await (handler as (...a: unknown[]) => unknown)(...args);
          } catch (err) {
            throw inOwnerWords(room, err, locale());
          }
          return fitAndReport(room, name as keyof typeof rpcContract, answer);
        },
      ]),
    ) as typeof handlers;
    return room.rpc.register(contract, fitted, options);
  };
}
