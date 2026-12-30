import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { BoardLocale } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { isAnswerLost } from "./owner-errors";
import { applySnapshot } from "./store";
import { useKept } from "./ui";
import { arabic } from "../shared/arabic";

export type StopQuestion = "stop" | "resume";

/** What the quick search leads to instead of a card: the question before the work stops. */
export const ASKS_STOP = "stop";

/** So long the first agent needs at most. After that the page says again what it sees. */
const STARTS_IN_MS = 90_000;

/** When he let the work of one project, or of all for null, go on. It is 0 again once somebody works. */
export const useResumedAt = (projectId: string | null) => useKept(`work of ${projectId ?? "all"} resumed at`, 0);

/** Stops the work of one project, or of all for null, and lets it go on, after a question where he has to know something first. */
export function useStopWork({
  projectId,
  stopped,
  overLimit,
  atWork,
  ledTo,
  locale,
}: {
  projectId: string | null;
  stopped: boolean;
  /** Going on today spends more than the limit he has set. */
  overLimit: boolean;
  /** Somebody works there. */
  atWork: boolean;
  /** What a notice or the search led to. */
  ledTo: string | null;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [asked, setAsked] = useState<StopQuestion | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [wentOn, setWentOn] = useState(false);
  const [resumedAt, setResumedAt] = useResumedAt(projectId);
  const outdated = asked === "stop" ? stopped : asked === "resume" && !overLimit;

  const ask = (question: StopQuestion | null) => {
    setFailure(null);
    setAsked(question);
  };
  useEffect(() => {
    if (ledTo === ASKS_STOP) ask("stop");
  }, [ledTo]);
  // Stopped or resumed from another window: the question must not come back with the next change.
  useEffect(() => {
    if (outdated) ask(null);
  }, [outdated]);

  useEffect(() => {
    if (!resumedAt) return;
    if (atWork || stopped) return setResumedAt(() => 0);
    const timer = setTimeout(() => setResumedAt(() => 0), resumedAt + STARTS_IN_MS - Date.now());
    return () => clearTimeout(timer);
  }, [resumedAt, atWork, stopped]);

  const set = async (paused: boolean) => {
    const wish = { projectId, paused, stopActive: paused };
    setBusy(true);
    let worked = true;
    if (asked) {
      // The question stays until it worked or he closes it: a message that vanishes would let him believe that all is stopped.
      try {
        applySnapshot((await rpc.call("pauseOrResumeProject", wish)).snapshot);
        ask(null);
      } catch (err) {
        console.warn("[executive-center]", err);
        worked = false;
        const why = isAnswerLost(err) ? (ar ? arabic` لا يصل Cloudroom الآن.` : " Cloudroom cannot be reached.") : "";
        setFailure((paused ? (ar ? arabic`لم يتوقف شيء بعد.` : "Nothing has stopped yet.") : ar ? arabic`لم يُستأنف العمل بعد.` : "Work has not gone on yet.") + why);
      }
    } else {
      worked = (await act(() => rpc.call("pauseOrResumeProject", wish), { failed: { ar: arabic`لم يُستأنف العمل. حاول مرة أخرى.`, en: "The work did not go on. Please try again." } })) !== null;
    }
    if (worked) setWentOn(!paused);
    if (worked && !paused) setResumedAt(Date.now);
    setBusy(false);
  };

  return {
    stopped,
    busy,
    question: outdated ? null : asked,
    /** Why his answer to the question changed nothing yet. */
    failure,
    /** He let it go on since he opened this page. */
    wentOn,
    /** He let it go on, and the first agent is still on its way. */
    resuming: resumedAt > 0 && !atWork && !stopped,
    set,
    ask,
    resume: () => (overLimit ? ask("resume") : void set(false)),
  };
}
