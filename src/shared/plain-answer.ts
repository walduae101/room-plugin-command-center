/** The line in a manager's answer after which only the team reads on. */
const TEAM_PART = { ar: "للفريق:", en: "For the team:" } as const;

/** He got "48/48 and 200 fingerprints, still on HOLD" as an answer and could not tell what he had. */
export const answerRule = (ar: boolean): string =>
  `He is no specialist and has not followed the work. Every answer here begins with 1 to 3 short sentences in everyday ${ar ? "standard Arabic, never dialect" : "words"}: what he has now, what is missing, what he must do. No codes, test counts, HOLD, names of files, tests or tools. What only the team needs comes last, under a line "${ar ? TEAM_PART.ar : TEAM_PART.en}".`;

/** What stands before the part for the team, or the whole text where there is no such part or nothing before it. */
export function partForHim(text: string): string {
  const at = text.search(/^[\s>#*_-]*(?:للفريق|for the team)[\s*_]*(?::|$)/imu);
  return (at > 0 && text.slice(0, at).trim()) || text;
}
