/** At most `most` characters: a longer text ends at a word, with "…". */
export function cutAtWord(text: string, most: number): string {
  const whole = text.trim();
  if (whole.length <= most) return whole;
  // Not inside a joined character, nor inside a sign like [REDACTED_KEY].
  const start = whole.slice(0, new Intl.Segmenter().segment(whole).containing(most - 1)!.index).replace(/\[[A-Z_]*$/, "");
  const word = /\s/.test(whole[start.length]!) ? start.length : start.search(/\s\S*$/u);
  // A text without spaces, or with one long address at its end, is cut inside it.
  const kept = word > most / 2 ? start.slice(0, word) : start;
  return `${kept.replace(/[\s.,،؛;:]+$/u, "")}…`;
}

/** For one block of a prompt: every criterion that a packet may hold fits, and hardly a real task has more reports. */
export const BLOCK_ROOM = 42_000;

/** The entries that fit into `room` characters, each of them whole: half a command or path is another one. */
export function wholeEntries(entries: readonly string[], room: number, between: string): { text: string; left: number } {
  let text = "";
  let left = 0;
  for (const entry of entries) {
    const longer = text ? text + between + entry : entry;
    if (longer.length <= room) text = longer;
    else left += 1;
  }
  return { text, left };
}

/** Stands under such a block, so that nobody takes silence for "all is well". */
export const missingLine = (left: number, all: number, then: string): string =>
  left > 0 ? `MISSING: ${left} of ${all} entries had no room here, so you have not seen them. Never count them as done, checked or settled, and ${then}` : "";
