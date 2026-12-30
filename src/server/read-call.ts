import type { z } from "zod";
import { cutAtWord } from "../shared/cut-text";

type CallRead<T> = { success: true; data: T; cut: string | undefined } | { success: false; error: z.ZodError };

/**
 * Reads the parameters of an agent's tool. A model cannot count characters, and a refusal makes it write everything
 * again, so the fields in `decoration` are cut to the schema's own limit instead: a text at a word, a list after its
 * first entries. `cut` tells the agent in one line. A list is named "attachments", a field of its entries
 * "attachments[].label".
 *
 * Name only what nobody decides by: neither a person nor a guard nor another agent learns what was cut off.
 */
export function readCall<T>(schema: z.ZodType<T>, params: unknown, decoration: readonly string[]): CallRead<T> {
  const call = structuredClone(params);
  const cut = new Map<string, string>();
  for (;;) {
    const read = schema.safeParse(call);
    if (read.success) {
      const told = cut.size > 0 ? `Saved, but cut: ${[...cut.values()].join(", ")}. Do not send it again.` : undefined;
      return { ...read, cut: told };
    }
    let changed = false;
    for (const issue of read.error.issues) {
      const field = issue.path.map((key) => (typeof key === "number" ? "[]" : `.${String(key)}`)).join("").slice(1);
      if (issue.code !== "too_big" || !decoration.includes(field)) continue;
      const most = Number(issue.maximum);
      const holder = issue.path.slice(0, -1).reduce((at, key) => at[key as string]!, call as Holder);
      const key = issue.path.at(-1) as string;
      const value = holder[key] as unknown as string | unknown[];
      cut.set(field, typeof value === "string" ? `${field} to ${most} characters` : `${field} to the first ${most} of ${value.length}`);
      (holder as Record<string, unknown>)[key] = typeof value === "string" ? cutAtWord(value, most) : value.slice(0, most);
      changed = true;
    }
    if (!changed) return read;
  }
}

type Holder = { [key: string]: Holder };

type FieldShape = {
  type?: unknown;
  enum?: readonly unknown[];
  items?: unknown;
  properties?: Record<string, unknown>;
  required?: readonly string[];
};

/** The fields of a tool in one line: `{ taskId: string, kind?: "report" | "link", caveats?: string[] }`. */
export function fieldsOf(shape: unknown): string {
  const { type, enum: options, items, properties, required = [] } = (shape ?? {}) as FieldShape;
  if (options) return options.map((option) => JSON.stringify(option)).join(" | ");
  if (properties) {
    const fields = Object.entries(properties).map(([name, field]) => `${name}${required.includes(name) ? "" : "?"}: ${fieldsOf(field)}`);
    return `{ ${fields.join(", ")} }`;
  }
  if (type === "array") {
    const entry = items ? fieldsOf(items) : "any";
    return entry.includes(" | ") && !entry.startsWith("{") ? `(${entry})[]` : `${entry}[]`;
  }
  return Array.isArray(type) ? type.join(" | ") : typeof type === "string" ? type : "any";
}

export const INVALID_CALL = "Invalid parameters. ";

/**
 * Some programs do not show their agent the fields of our tools: it guesses one name after the other, and every guess
 * costs a call. So the first refusal lists them all. A text that is only too long has the right name already.
 */
export function namesFields(refusal: string): boolean {
  return refusal.startsWith(INVALID_CALL) && /Unrecognized key|There is no field|received undefined|Invalid (?:input|option)/.test(refusal);
}
