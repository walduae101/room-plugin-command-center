import { isSameSetting, type Press } from "../shared/press-order";

/** A call that the board has given up does not arrive later than this. */
const REMEMBERED_MS = 10 * 60_000;

/**
 * The board waits 20 seconds for an answer. A press may still arrive after that, and then his newer one on the
 * same setting has to win: this throws for the older one, before it changes anything.
 */
export function guardPresses(): (press: Press) => void {
  let seen: Array<Press & { at: number }> = [];
  return (press) => {
    const now = Date.now();
    seen = seen.filter(({ at }) => now - at < REMEMBERED_MS);
    if (seen.some((s) => s.window === press.window && s.n > press.n && isSameSetting(s.touches, press.touches))) {
      throw new Error("A newer press on the same setting was here first. This older one changes nothing.");
    }
    seen.push({ ...press, at: now });
  };
}
