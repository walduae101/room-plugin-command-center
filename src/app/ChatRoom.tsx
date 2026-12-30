import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { experimental_useSidebarThreads, useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { cutAtWord } from "../shared/cut-text";
import { SHOWN } from "../shared/field-limits";
import { taskName } from "../shared/governance-policy";
import { EXECUTIVE_SCOPE } from "../shared/owner-order";
import { ownerQueue } from "../shared/owner-queue";
import {
  formatCompactRelativeActivity,
  isSeatActive,
  ownName,
  resolveSeatRoleKey,
  typedTextDir,
  type AgentMessageItem,
  type AgentSeat,
  type BoardLocale,
  type ProjectProfile,
} from "../shared/ui-model";
import { AgentRoleIcon } from "./AgentRoleIcon";
import { boardAction } from "./board-action";
import { LeftProjectLine, StaleBoardLine } from "./BoardStatus";
import { questionsNow } from "./chat-suggestions";
import { DotsMenu, MenuRow } from "./DotsMenu";
import { InteractiveThreadChat } from "./InteractiveThreadChat";
import { OrderCard } from "./OrderCard";
import { CHAT_NOT_OPENED, MANAGER_NOT_STARTED, NOT_SENT } from "./owner-errors";
import { isAtWork } from "./project-now";
import { restsForHim } from "./project-work";
import { Sheet } from "./Sheet";
import { setActiveChatSeatId, setGmAutoStartProjectId, setGmChatScope, useBoardUi } from "./store";
import { STATE_WORDS, teamOf, type Mate } from "./TeamRow";
import { Onward, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

type OpenChat =
  | { with: "executive"; project: null; seat: null; threadId: string | null }
  | { with: "manager"; project: ProjectProfile; seat: null; threadId: string | null }
  | { with: "agent"; project: ProjectProfile | null; seat: AgentSeat; threadId: string | null };

/** Suggestions beside the field at one time. */
const SUGGESTIONS = 3;
/** Newest messages between the agents that he can read here. */
const AGENT_MESSAGES = 20;

/** Whether somebody works in this chat right now. */
export function useAtWork(): (threadId: string | null | undefined) => boolean {
  const { threads } = experimental_useSidebarThreads();
  return (threadId) => Boolean(threadId && threads?.some((t) => t.id === threadId && isAtWork(t)));
}

/** Whose chat this window has open: the Executive GM, the manager of a project, or one of its agents. */
function useOpenChat(): OpenChat {
  const { snapshot, selectedProjectId, gmChatScope, activeChatSeatId } = useBoardUi();
  return useMemo(() => {
    const onBoard = (id: string | null) => snapshot.projects.find((p) => p.projectId === id && !p.hidden) ?? null;
    const project = gmChatScope === "executive" ? null : onBoard(gmChatScope) ?? onBoard(selectedProjectId);
    const seat = snapshot.seats.find((s) => s.id === activeChatSeatId && !s.isGm) ?? null;
    if (seat) {
      const projectId = (seat.scope === "project" && seat.projectId) || (project?.projectId ?? null);
      const threadId = snapshot.seatThreads?.find((t) => t.seatId === seat.id && (t.projectId ?? null) === projectId)?.threadId ?? null;
      // Who leaves the team while the owner writes to him keeps his chat: the text must not go to somebody else.
      if (isSeatActive(seat) || threadId) return { with: "agent", project: onBoard(projectId), seat, threadId };
    }
    if (project && activeChatSeatId !== "executive") return { with: "manager", project, seat: null, threadId: project.gmThreadId ?? null };
    return { with: "executive", project: null, seat: null, threadId: snapshot.gmThreadId };
  }, [snapshot, selectedProjectId, gmChatScope, activeChatSeatId]);
}

/** The chats with the team: one is open, the others of the same project are one press away. */
export function ChatRoom({ onOpenTask, onClose }: { onOpenTask: (taskId: string) => void; onClose?: () => void }) {
  const { snapshot, locale, gmAutoStartProjectId } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const atWork = useAtWork();
  const ar = locale === "ar";
  const act = boardAction(ar);
  const chat = useOpenChat();
  const { project, seat, threadId } = chat;
  const [starting, setStarting] = useState(false);
  const [asksForNew, setAsksForNew] = useState(false);
  const [showsMessages, setShowsMessages] = useState(false);

  const queue = useMemo(() => ownerQueue(snapshot, project?.projectId ?? null), [snapshot, project?.projectId]);
  const asked = useMemo(() => restsForHim(snapshot, queue), [snapshot, queue]);
  const team = useMemo(
    () => (project ? teamOf(snapshot, project, queue, atWork(project.gmThreadId), locale) : []),
    [snapshot, project, queue, atWork(project?.gmThreadId), locale],
  );
  const mates: Mate[] = team.map((mate) => (mate.seatId === null ? { ...mate, name: managerOf(project!, ar) } : mate));
  if (seat && !mates.some((mate) => mate.seatId === seat.id)) {
    mates.push({ seatId: seat.id, name: ownName(seat.name, ar), role: resolveSeatRoleKey(seat), state: "resting" });
  }
  // The row keeps its order while it is open: nobody who begins to work slides under his finger.
  const row = useRef<{ of: string | null; seats: (string | null)[] }>({ of: null, seats: [] });
  if (row.current.of !== (project?.projectId ?? null)) row.current = { of: project?.projectId ?? null, seats: [] };
  const seats = row.current.seats;
  for (const mate of mates) if (!seats.includes(mate.seatId)) seats.push(mate.seatId);
  mates.sort((a, b) => seats.indexOf(a.seatId) - seats.indexOf(b.seatId));
  const openName = seat ? mates.find((mate) => mate.seatId === seat.id)!.name : project ? managerOf(project, ar) : executiveGm(ar);

  const start = async (forSeat: AgentSeat | null, forceRecreate: boolean) => {
    setStarting(true);
    if (forSeat) {
      const projectId = (forSeat.scope === "project" && forSeat.projectId) || (project?.projectId ?? null);
      await act(() => rpc.call("ensureAgentSeatThread", { seatId: forSeat.id, projectId, forceRecreate }), { failed: CHAT_NOT_OPENED });
    } else if (project) {
      await act(() => rpc.call("ensureProjectGmThread", { projectId: project.projectId, forceRecreate }), { failed: MANAGER_NOT_STARTED });
    } else {
      await act(() => rpc.call("ensureGmThread", { forceRecreate }), { failed: MANAGER_NOT_STARTED });
    }
    setStarting(false);
  };

  // He pressed this chat on the board, so it starts without a second press.
  const pressed = gmAutoStartProjectId !== null && gmAutoStartProjectId === (project?.projectId ?? "executive");
  useEffect(() => {
    if (!pressed || starting) return;
    setGmAutoStartProjectId(null);
    if (!threadId) void start(seat, false);
  }, [pressed, starting, threadId]);

  const openMate = (mate: Mate) => {
    if (mate.seatId === null) {
      setGmChatScope(project!.projectId);
      setActiveChatSeatId("project_gm");
      return;
    }
    setActiveChatSeatId(mate.seatId);
    const next = snapshot.seats.find((s) => s.id === mate.seatId);
    const has = snapshot.seatThreads?.some((t) => t.seatId === mate.seatId && t.projectId === project?.projectId);
    if (next && !has) void start(next, false);
  };

  const begun = seat
    ? snapshot.tasks.filter((t) => t.assignedSeatId === seat.id && t.stage === "doing" && (!project || t.projectId === project.projectId))
    : [];
  const doing = begun.find((t) => !asked.has(t.id)) ?? begun[0];
  // "Started a step" is a line of the board itself, nobody wrote it.
  const messages = project
    ? (snapshot.agentMessages ?? []).filter((m) => m.projectId === project.projectId && !m.body.startsWith('Started "'))
    : [];

  return (
    <div
      className={`cc-fixed-flush cc-chat-room${chat.with === "executive" ? " cc-gm-exec-frame" : ""}`}
      data-chat={chat.with}
      dir={ar ? "rtl" : "ltr"}
    >
      {chat.with === "executive" ? <span className="cc-gm-exec-sheen" aria-hidden="true" /> : null}
      <div className="cc-chat-head">
        {chat.with === "executive" ? (
          <h2 className="cc-chat-who">
            <AgentRoleIcon roleKey="gm_exec" />
            <span>{openName}</span>
            <StateWord state={atWork(threadId) ? "running" : "resting"} ar={ar} />
          </h2>
        ) : (
          <>
            <h2 className="cc-sr-only">{ar ? arabic`محادثة ${openName}` : `Chat with ${openName}`}</h2>
            <TeamTabs mates={mates} open={seat?.id ?? null} locale={locale} onOpen={openMate} />
          </>
        )}
        <DotsMenu label={ar ? arabic`خيارات المحادثة` : "Chat options"} locale={locale}>
          {threadId ? (
            <MenuRow onPress={() => navigate.toThread(threadId, { split: true })}>
              {ar ? arabic`افتحها في صفحة Cloudroom` : "Open it in Cloudroom"}
            </MenuRow>
          ) : null}
          {chat.with === "executive" && snapshot.executiveOpsThreadId ? (
            <MenuRow onPress={() => navigate.toThread(snapshot.executiveOpsThreadId!, { split: true })}>
              {ar ? arabic`ما يناقشه معه مديرو المشاريع` : "What the project managers discuss with him"}
            </MenuRow>
          ) : null}
          {messages.length > 0 ? (
            <MenuRow onPress={() => setShowsMessages(true)}>{ar ? arabic`ما كتبه الوكلاء بعضهم لبعض` : "What the agents wrote to each other"}</MenuRow>
          ) : null}
          <MenuRow onPress={() => (threadId ? setAsksForNew(true) : void start(seat, false))}>
            {ar ? arabic`ابدأ محادثة جديدة` : "Start a new chat"}
          </MenuRow>
        </DotsMenu>
        {onClose ? (
          <button type="button" className="cc-round-btn" aria-label={ar ? arabic`إغلاق المحادثة` : "Close the chat"} onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        ) : null}
      </div>

      <StaleBoardLine />
      <LeftProjectLine nowOpen={ar ? arabic`هذه الآن محادثة ${openName}.` : `This is now the chat with ${chat.with === "executive" ? "the Executive GM" : openName}.`} />
      {seat && !isSeatActive(seat) ? (
        <p className="cc-chat-note" role="status">
          {ar
            ? arabic`غادر ${openName} الفريق. تبقى محادثته هنا للقراءة. للعمل الجديد اكتب إلى مدير المشروع.`
            : `${openName} has left the team. This chat stays here to read. For new work write to the project's manager.`}
        </p>
      ) : null}
      {doing ? (
        <button type="button" className="cc-chat-now" onClick={() => onOpenTask(doing.id)}>
          <span>
            {asked.has(doing.id) ? (ar ? arabic`ينتظرك في: ` : "Needs you for: ") : ar ? arabic`يعمل الآن على: ` : "Works now on: "}
            <OwnDir>{taskName(doing)}</OwnDir>
          </span>
          <Onward />
        </button>
      ) : null}

      {threadId ? (
        <div className="cc-fixed-chat" role="region" aria-label={ar ? arabic`محادثة ${openName}` : `Chat with ${openName}`}>
          <InteractiveThreadChat
            threadId={threadId}
            projectId={project?.projectId ?? null}
            locale={locale}
            permissionPolicy="editable"
            hideNativeFollowUps={chat.with !== "agent"}
          />
        </div>
      ) : (
        <div className="cc-chat-empty">
          <p>{ar ? arabic`لم تبدأ هذه المحادثة بعد.` : "This chat has not started yet."}</p>
          <button type="button" className="cc-answer-btn cc-answer-main" disabled={starting} onClick={() => void start(seat, false)}>
            {starting ? (ar ? arabic`تبدأ الآن…` : "Starting…") : ar ? arabic`ابدأ المحادثة` : "Start the chat"}
          </button>
        </div>
      )}
      {chat.with === "agent" ? null : (
        <OrderCard
          key={project?.projectId ?? EXECUTIVE_SCOPE}
          scope={project?.projectId ?? EXECUTIVE_SCOPE}
          isAtWork={atWork}
          onOpenTask={onOpenTask}
          onLeave={onClose}
          otherwise={project ? null : <Suggestions />}
        />
      )}

      <Sheet open={asksForNew} onClose={() => setAsksForNew(false)} title={ar ? arabic`ابدأ محادثة جديدة؟` : "Start a new chat?"} locale={locale}>
        <p>
          {seat
            ? ar
              ? arabic`تبدأ المحادثة الجديدة بلا ما دار هنا، وتبقى القديمة في أرشيف Cloudroom.`
              : "The new chat starts without what was said here. The old one stays in Cloudroom's archive."
            : ar
              ? arabic`ينتقل ملخص ما دار هنا إلى المحادثة الجديدة، وتبقى القديمة في أرشيف Cloudroom.`
              : "A summary of this chat goes along into the new one, and the old one stays in Cloudroom's archive."}
        </p>
        <div className="cc-answers cc-answers-even">
          <button
            type="button"
            className="cc-answer-btn"
            onClick={() => {
              setAsksForNew(false);
              void start(seat, true);
            }}
          >
            {ar ? arabic`ابدأ الجديدة` : "Start the new one"}
          </button>
          <button type="button" className="cc-answer-btn" onClick={() => setAsksForNew(false)}>
            {ar ? arabic`ابقَ هنا` : "Stay here"}
          </button>
        </div>
      </Sheet>
      <Sheet
        open={showsMessages}
        onClose={() => setShowsMessages(false)}
        title={ar ? arabic`ما كتبه الوكلاء بعضهم لبعض` : "What the agents wrote to each other"}
        locale={locale}
      >
        <AgentMessages messages={messages.slice(0, AGENT_MESSAGES)} locale={locale} />
      </Sheet>
    </div>
  );
}

const executiveGm = (ar: boolean) => (ar ? arabic`المدير التنفيذي` : "Executive GM");
const managerOf = (project: ProjectProfile, ar: boolean) => (ar ? arabic`مدير ${project.name}` : `${project.name} manager`);

function StateWord({ state, ar, hidden = false }: { state: Mate["state"]; ar: boolean; hidden?: boolean }) {
  const word = STATE_WORDS[state][ar ? "ar" : "en"];
  return <span className={`cc-state cc-state-${state}`}>{hidden ? <span className="cc-sr-only">{word}</span> : word}</span>;
}

/** The manager and his team in one row. The open one also says in words what he does. */
function TeamTabs({ mates, open, locale, onOpen }: { mates: readonly Mate[]; open: string | null; locale: BoardLocale; onOpen: (mate: Mate) => void }) {
  const ar = locale === "ar";
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    row.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [open]);

  // Opening a chat can start an agent, so the arrow keys only move the focus; Enter or Space opens it.
  const onKeyDown = (e: KeyboardEvent) => {
    const tabs = [...row.current!.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const onward = ar ? "ArrowLeft" : "ArrowRight";
    const back = ar ? "ArrowRight" : "ArrowLeft";
    const to = e.key === onward ? at + 1 : e.key === back ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    tabs[(to + tabs.length) % tabs.length]?.focus();
  };

  return (
    <div ref={row} className="cc-chat-tabs" role="tablist" aria-label={ar ? arabic`محادثات الفريق` : "Chats with the team"} onKeyDown={onKeyDown}>
      {mates.map((mate) => {
        const isOpen = mate.seatId === open;
        return (
          <button
            key={mate.seatId ?? "manager"}
            type="button"
            role="tab"
            aria-selected={isOpen}
            tabIndex={isOpen ? 0 : -1}
            className="cc-chat-tab"
            onClick={() => onOpen(mate)}
          >
            <AgentRoleIcon roleKey={mate.role} />
            <bdi>{mate.name}</bdi>
            <StateWord state={mate.state} ar={ar} hidden={!isOpen} />
          </button>
        );
      })}
    </div>
  );
}

/** Three short questions about what stands on the board now. A press sends exactly these words. */
function Suggestions() {
  const { snapshot, locale } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const act = boardAction(ar);
  const [sent, setSent] = useState<readonly string[]>([]);
  const [sending, setSending] = useState<string | null>(null);
  const waiting = useMemo(() => ownerQueue(snapshot).waiting.length, [snapshot]);
  const questions = questionsNow(snapshot, waiting, ar)
    .filter((q) => !sent.includes(q))
    .slice(0, SUGGESTIONS);
  if (questions.length === 0) return null;

  const send = async (words: string) => {
    if (sending) return;
    setSending(words);
    const arrived = await act(() => rpc.call("sendExecutiveGmFollowUp", { prompt: words, includeLivePulse: false }), { failed: NOT_SENT });
    setSending(null);
    if (arrived) setSent((was) => [...was, words]);
  };
  return (
    <div className="cc-chat-next" role="group" aria-label={ar ? arabic`أسئلة تُرسل بضغطة` : "Questions one press sends"}>
      {questions.map((words) => (
        <button key={words} type="button" className="cc-chat-question" aria-disabled={sending !== null} onClick={() => void send(words)}>
          <OwnDir>{words}</OwnDir>
        </button>
      ))}
    </div>
  );
}

function AgentMessages({ messages, locale }: { messages: readonly AgentMessageItem[]; locale: BoardLocale }): ReactNode {
  const ar = locale === "ar";
  const { snapshot } = useBoardUi();
  const nameOf = (seatId: string | null | undefined, before = "") => {
    const seat = snapshot.seats.find((s) => s.id === seatId);
    if (seat?.isGm || !seatId) return ar ? arabic`المدير` : "Manager";
    // Who has left is no longer on the board; his message still says who he was.
    return ownName(seat?.name ?? before, ar) || (ar ? arabic`زميل غادر الفريق` : "Someone who has left");
  };
  return (
    <ul className="cc-agent-messages">
      {messages.map((m) => (
        <li key={m.id}>
          <p className="cc-agent-message-head">
            <bdi>{m.fromName === "Owner" ? (ar ? arabic`أنت` : "You") : m.fromSeatId ? nameOf(m.fromSeatId, m.fromName) : ownName(m.fromName, ar)}</bdi>
            {ar ? arabic` إلى ` : " to "}
            <bdi>{m.kind === "broadcast" ? (ar ? arabic`الجميع` : "everyone") : nameOf(m.toSeatId)}</bdi>
            <span>{formatCompactRelativeActivity(m.createdAt, locale)}</span>
          </p>
          <p dir={typedTextDir(m.body, locale)}>{cutAtWord(m.body, SHOWN.message)}</p>
        </li>
      ))}
    </ul>
  );
}
