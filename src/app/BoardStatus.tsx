import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { ownerTime, type ProjectProfile } from "../shared/ui-model";
import { useNightLook } from "./night-look";
import {
  dismissLeftProject,
  fetchBoardSnapshotDeduped,
  getCompleteBoard,
  getUiState,
  useBoardUi,
  withBoardChanges,
} from "./store";
import { keepUnsent, storeUnsent } from "./unsent";
import { arabic } from "../shared/arabic";

const RETRY_PAUSES_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
const SLOW_LOAD_MS = 10_000;
/** Changes come in bursts: one question to the server for all of them. */
const BURST_MS = 500;
/** A short gap in the connection is normal. The owner hears about one that lasts. */
const CONNECTION_GRACE_MS = 5_000;

/**
 * Loads the board while there is none, tries again with growing pauses after a failure, and loads it
 * again after a lost connection: Cloudroom does not repeat the updates that were sent meanwhile.
 */
export function useBoardSync(): { load: () => Promise<void>; connectionLost: boolean } {
  const { hydrated, failedLoads } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const connection = useRealtimeConnectionState();
  const missedUpdates = useRef(false);
  const [connectionLost, setConnectionLost] = useState(false);

  const load = useCallback(
    () =>
      fetchBoardSnapshotDeduped(async () => {
        const since = getCompleteBoard().version;
        const board =
          since &&
          (await rpcRef.current
            .call("getBoardChanges", { since })
            .then(withBoardChanges, () => null));
        return board ? { snapshot: board } : rpcRef.current.call("getBoardSnapshot", null);
      }, "hydrate").then(
        () => undefined,
        () => undefined, // Counted in the store: that shows the line and starts the next try.
      ),
    [],
  );

  useEffect(() => {
    if (!hydrated) void load();
  }, [hydrated, load]);

  useEffect(() => {
    if (failedLoads === 0) return;
    const pause = RETRY_PAUSES_MS[Math.min(failedLoads, RETRY_PAUSES_MS.length) - 1];
    const timer = setTimeout(() => void load(), pause);
    return () => clearTimeout(timer);
  }, [failedLoads, load]);

  useEffect(() => {
    if (connection === "connected") {
      setConnectionLost(false);
      if (missedUpdates.current) void load();
      missedUpdates.current = false;
      return;
    }
    missedUpdates.current = true;
    const timer = setTimeout(() => setConnectionLost(true), CONNECTION_GRACE_MS);
    return () => clearTimeout(timer);
  }, [connection, load]);

  return { load, connectionLost };
}

/**
 * The server only says that something changed. This window then asks what, once for a burst of changes
 * and only while it can be seen; in the background it waits until the owner comes back to it.
 */
export function useBoardNotices(load: () => Promise<void>): void {
  const noticedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const catchUp = useCallback(
    (delay: number) => {
      // After a failed load `useBoardSync` tries again with growing pauses.
      if (timer.current !== null || document.hidden || getUiState().failedLoads > 0) return;
      if (noticedAt.current <= getCompleteBoard().updatedAt) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        if (!document.hidden) void load().then(() => catchUp(BURST_MS));
      }, delay);
    },
    [load],
  );

  useRealtime("state-changed", (payload) => {
    const { updatedAt } = (payload ?? {}) as { updatedAt?: unknown };
    if (typeof updatedAt !== "number") return;
    noticedAt.current = Math.max(noticedAt.current, updatedAt);
    catchUp(BURST_MS);
  });

  useEffect(() => {
    const onVisible = () => catchUp(0);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [catchUp]);
}

/** One quiet line about the board itself. The wrapper stays mounted, so a screen reader hears the change. */
function StatusLine({ children }: { children: ReactNode }) {
  return (
    <div className="cc-status-region" role="status">
      {children ? <div className="cc-status-line">{children}</div> : null}
    </div>
  );
}

function RetryButton({ load, ar }: { load: () => Promise<void>; ar: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="cc-btn"
      aria-disabled={busy}
      onClick={() => {
        if (busy) return;
        setBusy(true);
        void load().then(() => setBusy(false));
      }}
    >
      {ar ? arabic`إعادة المحاولة` : "Try again"}
    </button>
  );
}

type BoardPlace = "page" | "chat" | "details";

/** The shape of a place whose data is still on its way: no number, no welcome and no start button. */
function BoardPending({ place, load }: { place: BoardPlace; load: () => Promise<void> }) {
  const { failedLoads, locale } = useBoardUi();
  const [slow, setSlow] = useState(false);
  const ar = locale === "ar";
  const failed = failedLoads > 0;

  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_LOAD_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div
      className={place === "page" ? "cc-shell" : "cc-fixed-flush"}
      dir={ar ? "rtl" : "ltr"}
      aria-busy={!failed}
    >
      <StatusLine>
        {failed ? (
          <>
            <span>
              {ar
                ? arabic`Cloudroom لا يستجيب. تعيد اللوحة المحاولة من نفسها.`
                : "Cloudroom does not answer. The board keeps trying by itself."}
            </span>
            <RetryButton load={load} ar={ar} />
          </>
        ) : slow ? (
          <span>{ar ? arabic`يستغرق التحميل وقتًا أطول من المعتاد.` : "This is taking longer than usual."}</span>
        ) : null}
      </StatusLine>
      {failed ? null : (
        <div className="cc-pending" data-place={place} aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      )}
    </div>
  );
}

/** Mounts a place only once the board is here, so that nothing in it can take an empty board for the truth. */
export function WithBoard({ place, children }: { place: BoardPlace; children: ReactNode }) {
  const { hydrated, snapshot } = useBoardUi();
  const { load } = useBoardSync();
  useNightLook();
  useState(keepUnsent);
  useEffect(storeUnsent, [snapshot]);
  return hydrated ? <>{children}</> : <BoardPending place={place} load={load} />;
}

/** The data stays on screen when later updates fail. This line says how old it is. */
export function StaleBoardLine() {
  const { failedLoads, receivedAt, locale } = useBoardUi();
  const { load, connectionLost } = useBoardSync();
  const ar = locale === "ar";
  const at = receivedAt === null ? "" : ownerTime(receivedAt, Date.now(), locale);
  return (
    <StatusLine>
      {failedLoads > 0 || connectionLost ? (
        <>
          <span>
            {ar ? arabic`Cloudroom لا يستجيب. آخر تحديث ${at}.` : `Cloudroom does not answer. Last update ${at}.`}
          </span>
          <RetryButton load={load} ar={ar} />
        </>
      ) : null}
    </StatusLine>
  );
}

/** Says why a link did not lead to the project of its address. The one he has hidden is a press away. */
export function LostLinkLine({
  project,
  nowOpen,
  onShowAgain,
  onDismiss,
}: {
  /** What the board still knows of it. */
  project: Pick<ProjectProfile, "name" | "pauseReason"> | null;
  nowOpen: string;
  onShowAgain: () => void;
  onDismiss: () => void;
}) {
  const ar = useBoardUi().locale === "ar";
  const isHidden = project !== null && project.pauseReason !== "removed";
  return (
    <StatusLine>
      <span>
        {project ? (
          <>
            {ar ? arabic`المشروع «` : "“"}
            <bdi>{project.name}</bdi>
            {ar ? "» " : "” "}
          </>
        ) : ar ? arabic`هذا المشروع ` : "This project "}
        {isHidden ? (ar ? arabic`مخفي. ` : "is hidden. ") : ar ? arabic`لم يعد على اللوحة. ` : "is no longer on the board. "}
        {nowOpen}
      </span>
      {isHidden ? (
        <button type="button" className="cc-btn" onClick={onShowAgain}>
          {ar ? arabic`أظهره` : "Show again"}
        </button>
      ) : null}
      <button type="button" className="cc-btn" onClick={onDismiss}>
        {ar ? arabic`حسنًا` : "OK"}
      </button>
    </StatusLine>
  );
}

/** Says that a project this window had open is no longer on the board, and what is open instead. */
export function LeftProjectLine({ nowOpen }: { nowOpen: string }) {
  const { leftProject, locale } = useBoardUi();
  const ar = locale === "ar";
  return (
    <StatusLine>
      {leftProject ? (
        <>
          <span>
            {ar ? arabic`المشروع «` : "“"}
            <bdi>{leftProject.name}</bdi>
            {leftProject.movedTo === null ? (
              ar ? arabic`» لم يعد على اللوحة. ` : "” is no longer on the board. "
            ) : (
              <>
                {ar ? arabic`» دُمج في «` : "” was merged into “"}
                <bdi>{leftProject.movedTo}</bdi>
                {ar ? "». " : "”. "}
              </>
            )}
            {nowOpen}
          </span>
          <button type="button" className="cc-btn" onClick={dismissLeftProject}>
            {ar ? arabic`حسنًا` : "OK"}
          </button>
        </>
      ) : null}
    </StatusLine>
  );
}
