/**
 * The owner's day: it starts at midnight on the clock of the computer Cloudroom runs on, never at
 * midnight UTC. Free of Node-only imports, because the windows use it too.
 */

/** "2026-12-28" for a moment on that day. */
export function localDayKey(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Midnight at the end of that day (days with a clock change have 23 or 25 hours). */
export function nextLocalMidnight(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}
