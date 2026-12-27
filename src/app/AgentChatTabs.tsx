import { useRef, type KeyboardEvent } from "react";
import {
  buildNumberedAgentTabs,
  formatCompactRelativeActivity,
  type AgentMessageItem,
  type AgentSeat,
  type AgentSeatThread,
  type BoardLocale,
  type NumberedAgentTabItem,
  type ProjectProfile,
  type SeatRoleIconKey,
  type TaskItem,
} from "../shared/ui-model";

export type AgentChatTabsProps = {
  seats: readonly AgentSeat[];
  tasks: readonly TaskItem[];
  seatThreads: readonly AgentSeatThread[];
  agentMessages?: readonly AgentMessageItem[];
  project: ProjectProfile | null;
  activeValue: string;
  includeGmTabs?: boolean;
  locale: BoardLocale;
  onSelect: (value: string, tabItem?: NumberedAgentTabItem) => void;
};

export function AgentRoleIcon({ roleKey }: { roleKey: SeatRoleIconKey }) {
  switch (roleKey) {
    case "gm_exec":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 18h18l-1.5-10-4.5 4L12 5l-3 7-4.5-4L3 18Z" />
          <path d="M5 21h14" />
        </svg>
      );
    case "gm_project":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5 15.5 8.5" />
        </svg>
      );
    case "architect":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="8" height="8" rx="1.5" />
          <rect x="13" y="13" width="8" height="8" rx="1.5" />
          <path d="M11 7h5a2 2 0 0 1 2 2v4" />
          <path d="M7 11v5a2 2 0 0 0 2 2h4" />
        </svg>
      );
    case "builder":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="8 7 3 12 8 17" />
          <polyline points="16 7 21 12 16 17" />
          <line x1="14" y1="5" x2="10" y2="19" />
        </svg>
      );
    case "qa":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-3Z" />
          <polyline points="9 12 11 14 15 10" />
        </svg>
      );
    case "reviewer":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case "researcher":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <line x1="20" y1="20" x2="16.2" y2="16.2" />
          <path d="M11 8v6M8 11h6" />
        </svg>
      );
    case "designer":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      );
    case "mobile":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
          <line x1="10.5" y1="18" x2="13.5" y2="18" />
        </svg>
      );
    case "security":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      );
    case "devops":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="6" rx="1.5" />
          <rect x="3" y="14" width="18" height="6" rx="1.5" />
          <line x1="7" y1="7" x2="7.01" y2="7" />
          <line x1="7" y1="17" x2="7.01" y2="17" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="12 3 20 7.5 20 16.5 12 21 4 16.5 4 7.5 12 3" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
      );
  }
}

function statusLabel(item: NumberedAgentTabItem, ar: boolean): string {
  if (item.liveState === "working") {
    return ar ? `يعمل ${item.activeDoingCount}` : `${item.activeDoingCount} live`;
  }
  if (item.liveState === "reviewing") {
    return ar ? `مراجعة ${item.activeReviewCount}` : `${item.activeReviewCount} rev`;
  }
  if (item.liveState === "ready") {
    return ar ? "متصل" : "ready";
  }
  return ar ? "خامل" : "idle";
}

/**
 * Creative horizontal Agent & GM chat tab strip.
 * Zero-zod, RTL/LTR keyboard navigable, 48px touch targets, Western digits 0-9,
 * bespoke role SVG icons, automatic role numbering when >1 agent shares a role,
 * and strictly real-data status indicators (no fake pulsing dots or sparkles).
 */
export function AgentChatTabs({
  seats,
  tasks,
  seatThreads,
  agentMessages = [],
  project,
  activeValue,
  includeGmTabs = true,
  locale,
  onSelect,
}: AgentChatTabsProps) {
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";
  const listRef = useRef<HTMLDivElement | null>(null);
  const items = buildNumberedAgentTabs({
    seats,
    tasks,
    seatThreads,
    agentMessages,
    projectId: project?.projectId ?? null,
    locale,
  });

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const el = listRef.current;
    if (!el) return;
    const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    if (tabs.length === 0) return;
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    let nextIdx = -1;
    if (e.key === "ArrowRight") {
      nextIdx = ar ? (idx - 1 + tabs.length) % tabs.length : (idx + 1) % tabs.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = ar ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = tabs.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      tabs[nextIdx]?.focus();
      tabs[nextIdx]?.click();
    }
  };

  return (
    <div className="cc-agent-tabs-shell" dir={dir}>
      <div
        ref={listRef}
        className="cc-agent-tabs-strip"
        role="tablist"
        aria-label={ar ? "تبويبات محادثات GM والوكلاء" : "GM and Agent chat tabs"}
        onKeyDown={handleKeyDown}
      >
        {includeGmTabs ? (
          <>
            <button
              type="button"
              role="tab"
              aria-selected={activeValue === "executive"}
              tabIndex={activeValue === "executive" ? 0 : -1}
              className={`cc-agent-tab cc-agent-tab-exec${activeValue === "executive" ? " is-active" : ""}`}
              onClick={() => onSelect("executive")}
            >
              <span className="cc-agent-tab-icon cc-agent-icon-exec">
                <AgentRoleIcon roleKey="gm_exec" />
              </span>
              <span className="cc-agent-tab-copy">
                <span className="cc-agent-tab-name">
                  {ar ? "GM التنفيذي" : "Executive GM"}
                </span>
                <span className="cc-agent-tab-role">
                  {ar ? "المدير التنفيذي" : "All projects"}
                </span>
              </span>
            </button>

            {project ? (
              <button
                type="button"
                role="tab"
                aria-selected={activeValue === "project_gm"}
                tabIndex={activeValue === "project_gm" ? 0 : -1}
                className={`cc-agent-tab cc-agent-tab-proj-gm${activeValue === "project_gm" ? " is-active" : ""}`}
                onClick={() => onSelect("project_gm")}
              >
                <span className="cc-agent-tab-icon cc-agent-icon-proj-gm">
                  <AgentRoleIcon roleKey="gm_project" />
                </span>
                <span className="cc-agent-tab-copy">
                  <span className="cc-agent-tab-name">
                    <bdi>{`GM — ${project.name}`}</bdi>
                  </span>
                  <span className="cc-agent-tab-role">
                    {ar ? "مدير المشروع" : "Project GM"}
                  </span>
                </span>
              </button>
            ) : null}

            <span className="cc-agent-tabs-sep" aria-hidden="true" />
          </>
        ) : null}

        {items.map((item) => {
          const isSelected = activeValue === item.seat.id;
          return (
            <button
              key={item.seat.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              tabIndex={isSelected ? 0 : -1}
              className={`cc-agent-tab cc-agent-tab-seat cc-seat-state-${item.liveState}${isSelected ? " is-active" : ""}`}
              style={{ "--cc-seat-accent": item.seat.color || "#4d88f7" } as React.CSSProperties}
              title={item.activeTaskTitle ? `${item.displayName} — ${item.activeTaskTitle}` : item.displayName}
              onClick={() => onSelect(item.seat.id, item)}
            >
              <span className="cc-agent-tab-icon">
                <AgentRoleIcon roleKey={item.roleKey} />
              </span>
              <span className="cc-agent-tab-copy">
                <span className="cc-agent-tab-name">
                  <bdi>{item.displayName}</bdi>
                  {item.roleIndex !== null ? (
                    <span className="cc-agent-tab-num cc-ltr-num">#{item.roleIndex}</span>
                  ) : null}
                </span>
                <span className="cc-agent-tab-role">
                  <span className="cc-agent-tab-state">{statusLabel(item, ar)}</span>
                  {item.recentMessagesCount > 0 ? (
                    <span className="cc-agent-tab-msg cc-ltr-num">
                      {`${item.recentMessagesCount} msg`}
                    </span>
                  ) : null}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Compact collapsible feed showing recent inter-agent coordination messages
 * inside the active project chat frame (Decision 2. أ).
 */
export function TeamChatterStrip({
  messages,
  projectName,
  locale,
  onBroadcast,
}: {
  messages: readonly AgentMessageItem[];
  projectName: string;
  locale: BoardLocale;
  onBroadcast?: (body: string) => Promise<void>;
}) {
  const ar = locale === "ar";
  if (messages.length === 0 && !onBroadcast) return null;
  const recent = messages.slice(0, 3);
  return (
    <details className="cc-agent-team-feed" dir={ar ? "rtl" : "ltr"}>
      <summary className="cc-agent-team-feed-summary">
        <span>
          {ar
            ? `رسائل الفريق — ${projectName}`
            : `Team chatter — ${projectName}`}
        </span>
        <span className="cc-meta-chip cc-ltr-num">{messages.length}</span>
      </summary>
      <div className="cc-agent-team-feed-body">
        {recent.length === 0 ? (
          <p className="cc-muted">
            {ar
              ? "لا توجد رسائل متبادلة بين الوكلاء بعد."
              : "No peer messages recorded yet."}
          </p>
        ) : (
          recent.map((m) => (
            <div key={m.id} className="cc-agent-team-msg">
              <div className="cc-agent-team-msg-head">
                <span className="cc-cell-strong">
                  <bdi>{m.fromName || m.fromSeatId || "System"}</bdi>
                </span>
                <span className="cc-muted">
                  {m.kind === "broadcast"
                    ? ar ? "إلى الجميع" : "to all"
                    : m.toSeatId === "seat_gm"
                      ? "GM"
                      : m.toSeatId ?? ""}
                </span>
                <span className="cc-muted cc-ltr-num">
                  {formatCompactRelativeActivity(m.createdAt, locale)}
                </span>
              </div>
              <p className="cc-agent-team-msg-text">
                <bdi>{m.body}</bdi>
              </p>
            </div>
          ))
        )}
      </div>
    </details>
  );
}
