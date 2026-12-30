import { useId, useState } from "react";
import type { OwnerQueue } from "../shared/owner-queue";
import { buildNumberedAgentTabs, ownName, type BoardLocale, type BoardSnapshot, type ProjectProfile, type SeatRoleIconKey } from "../shared/ui-model";
import { AgentRoleIcon } from "./AgentRoleIcon";
import { tasksAtWork } from "./project-now";
import { restsForHim } from "./project-work";
import { arabic } from "../shared/arabic";

export type Mate = { seatId: string | null; name: string; role: SeatRoleIconKey; state: "running" | "asks" | "resting" };

export const STATE_WORDS = {
  running: { ar: arabic`يعمل`, en: "Working" },
  asks: { ar: arabic`ينتظرك`, en: "Needs you" },
  resting: { ar: arabic`متاح`, en: "Free" },
};

/** One row on a phone. */
const FIRST = 4;

/** The manager, then who works or waits for the owner, then who is free. */
export function teamOf(board: BoardSnapshot, project: ProjectProfile, queue: Pick<OwnerQueue, "waiting" | "later">, managerAtWork: boolean, locale: BoardLocale): Mate[] {
  const ar = locale === "ar";
  const working = new Set(tasksAtWork(board, queue));
  const asks = restsForHim(board, { waiting: queue.waiting, later: [] });
  const agents = buildNumberedAgentTabs({
    seats: board.seats,
    tasks: board.tasks,
    seatThreads: board.seatThreads ?? [],
    projectId: project.projectId,
    locale,
  }).map((agent): Mate => {
    const name = ownName(agent.roleIndex === null ? agent.displayName : agent.displayName.replace(/ \d+$/, ""), ar);
    const open = board.tasks.filter((t) => t.projectId === project.projectId && t.assignedSeatId === agent.seat.id && t.stage !== "done");
    return {
      seatId: agent.seat.id,
      name: agent.roleIndex === null ? name : `${name} ${agent.roleIndex}`,
      role: agent.roleKey,
      state: open.some((t) => working.has(t)) ? "running" : open.some((t) => t.stage === "doing" && asks.has(t.id)) ? "asks" : "resting",
    };
  });
  const rank = { running: 0, asks: 1, resting: 2 };
  return [
    { seatId: null, name: ar ? arabic`المدير` : "Manager", role: "gm_project", state: managerAtWork ? "running" : "resting" },
    ...agents.sort((a, b) => rank[a.state] - rank[b.state]),
  ];
}

/** Who works on a project. A press opens the chat with one of them. */
export function TeamRow({
  snapshot,
  project,
  queue,
  managerAtWork,
  locale,
  onOpenChat,
}: {
  snapshot: BoardSnapshot;
  project: ProjectProfile;
  queue: OwnerQueue;
  managerAtWork: boolean;
  locale: BoardLocale;
  /** Null opens the chat with the manager. */
  onOpenChat: (seatId: string | null) => void;
}) {
  const ar = locale === "ar";
  const [all, setAll] = useState(false);
  const id = useId();
  const team = teamOf(snapshot, project, queue, managerAtWork, locale);
  // Nobody at work is left out.
  const shown = all ? team.length : Math.max(FIRST, 1 + team.slice(1).filter((mate) => mate.state !== "resting").length);
  return (
    <section className="cc-home-section" aria-labelledby={id}>
      <div className="cc-home-heading">
        <h2 id={id}>{ar ? arabic`الفريق` : "Team"}</h2>
        {team.length > Math.max(FIRST, shown) || all ? (
          <button type="button" className="cc-quiet-btn" aria-expanded={all} onClick={() => setAll((was) => !was)}>
            {all ? (ar ? arabic`أقل` : "Less") : ar ? arabic`كل الفريق (${team.length})` : `The whole team (${team.length})`}
          </button>
        ) : null}
      </div>
      <ul className="cc-team">
        {team.slice(0, shown).map((mate) => (
          <li key={mate.seatId ?? "manager"}>
            <button type="button" className="cc-mate" onClick={() => onOpenChat(mate.seatId)}>
              <span className="cc-mate-icon">
                <AgentRoleIcon roleKey={mate.role} />
              </span>
              <bdi className="cc-mate-name">{mate.name}</bdi>
              <span className={`cc-state cc-state-${mate.state}`}>{STATE_WORDS[mate.state][locale]}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
