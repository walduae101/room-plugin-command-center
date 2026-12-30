/**
 * What a press on a setting changes, from the whole down to the part: ["rights", project, ability]. Null stands
 * for all of them, and so does a part that is not named.
 */
export type Touches = readonly (string | null)[];

/** One press in one window of the board. The later one has the higher number, whatever its way to the server is. */
export type Press = { window: string; n: number; touches: (string | null)[] };

export const isSameSetting = (a: Touches, b: Touches): boolean =>
  a.every((part, i) => i >= b.length || part === null || b[i] === null || part === b[i]);
