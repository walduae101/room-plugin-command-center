import {
  computeSeatLiveState,
  isSeatActive,
  isSeatVisibleInProject,
  type AgentSeat,
  type ProjectProfile,
  type SeatLiveStatus,
  type SubtaskItem,
  type TaskItem,
  type ThreadRuntimeHint,
} from "../shared/ui-model";

type TeamStudioProps = {
  seats: readonly AgentSeat[];
  projects?: readonly ProjectProfile[];
  selectedProjectId?: string | null;
  tasks: readonly TaskItem[];
  subtasks: readonly SubtaskItem[];
  threadsById: ReadonlyMap<string, ThreadRuntimeHint>;
  locale: "ar" | "en";
  selectedSeatId: string | null;
  onSelectSeat: (seat: AgentSeat, activeTask: TaskItem | null) => void;
  onRetireSeat?: (seat: AgentSeat) => void;
  onReactivateSeat?: (seat: AgentSeat) => void;
};

const STATUS_BADGE_COLORS: Record<SeatLiveStatus, string> = {
  WORKING: "#4d88f7",
  THINKING: "#a78bfa",
  REVIEW: "#f59e0b",
  BLOCKED: "#ef4444",
  WAITING_INPUT: "#f59e0b",
  IDLE: "#71717a",
};

const STATUS_TEXT_AR: Record<SeatLiveStatus, string> = {
  WORKING: "يعمل الآن",
  THINKING: "يخطط",
  REVIEW: "مراجعة",
  BLOCKED: "متوقف",
  WAITING_INPUT: "ينتظر قرارك",
  IDLE: "متاح",
};

const STATUS_TEXT_EN: Record<SeatLiveStatus, string> = {
  WORKING: "Working",
  THINKING: "Planning",
  REVIEW: "In Review",
  BLOCKED: "Blocked",
  WAITING_INPUT: "Needs Input",
  IDLE: "Idle",
};

function shortLabel(text: string, max = 18): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function AvatarShape({
  kind,
  color,
  hat,
}: {
  kind: AgentSeat["avatarKind"];
  color: string;
  hat: AgentSeat["hat"];
}) {
  return (
    <g>
      {kind === "cube" ? (
        <rect x={-16} y={-20} width={32} height={26} rx={7} fill={color} />
      ) : kind === "orb" ? (
        <circle cx={0} cy={-7} r={15} fill={color} />
      ) : kind === "visor" ? (
        <rect x={-17} y={-18} width={34} height={22} rx={11} fill={color} />
      ) : (
        <rect x={-14} y={-21} width={28} height={28} rx={14} fill={color} />
      )}
      <rect x={-10} y={-12} width={20} height={10} rx={5} fill="#0f0f12" opacity={0.85} />
      <circle cx={-4.5} cy={-7} r={2} fill="#f4f4f5" />
      <circle cx={4.5} cy={-7} r={2} fill="#f4f4f5" />
      {hat === "crown" ? (
        <path
          d="M -10 -22 L -12 -32 L -4 -26 L 0 -34 L 4 -26 L 12 -32 L 10 -22 Z"
          fill="#eab308"
        />
      ) : hat === "hardhat" ? (
        <path d="M -14 -20 A 14 10 0 0 1 14 -20 Z" fill="#f59e0b" />
      ) : hat === "headset" ? (
        <g stroke="#e4e4e7" strokeWidth={2.5} fill="none">
          <path d="M -17 -10 A 17 16 0 0 1 17 -10" />
          <line x1={17} y1={-6} x2={12} y2={-1} />
        </g>
      ) : hat === "visor" ? (
        <rect x={-14} y={-22} width={28} height={5} rx={2.5} fill="#38bdf8" />
      ) : hat === "cap" ? (
        <path d="M -13 -19 A 13 9 0 0 1 13 -19 L 19 -17 L -13 -17 Z" fill="#27272a" />
      ) : null}
    </g>
  );
}

/**
 * Lightweight interactive SVG Team Studio inspired by Company-Board.
 * Places the single Executive GM at center and distributes up to 30 desks around it
 * with honest live task statuses, numeric progress bars, and zero WebGL overhead.
 */
export function TeamStudio({
  seats,
  projects,
  selectedProjectId = null,
  tasks,
  subtasks,
  threadsById,
  locale,
  selectedSeatId,
  onSelectSeat,
  onRetireSeat,
  onReactivateSeat,
}: TeamStudioProps) {
  const projectNameById = new Map((projects ?? []).map((p) => [p.projectId, p.name]));
  const activeSeats = seats.filter((s) => isSeatVisibleInProject(s, selectedProjectId));
  const retiredSeats = seats.filter(
    (s) =>
      !s.archived &&
      !isSeatActive(s) &&
      (!selectedProjectId || s.projectId === selectedProjectId),
  );
  const gm = activeSeats.find((s) => s.isGm) ?? activeSeats[0] ?? null;
  const crew = activeSeats.filter((s) => s.id !== gm?.id);

  const width = 960;
  const height = 520;
  const cx = width / 2;
  const cy = height / 2 - 6;

  const positions = crew.map((seat, idx) => {
    const count = crew.length;
    const angle = (Math.PI * 2 * idx) / Math.max(1, count) - Math.PI / 2;
    const ringRadiusX = count > 10 ? 345 : 310;
    const ringRadiusY = count > 10 ? 185 : 165;
    const isOuter = count > 12 && idx % 2 === 1;
    const rx = isOuter ? ringRadiusX - 85 : ringRadiusX;
    const ry = isOuter ? ringRadiusY - 52 : ringRadiusY;
    return {
      seat,
      seatNumber: idx + 1,
      x: Math.round(cx + Math.cos(angle) * rx),
      y: Math.round(cy + Math.sin(angle) * ry),
    };
  });

  const busyCount = crew.filter((s) => {
    const st = computeSeatLiveState(s, tasks, subtasks, threadsById).status;
    return st === "WORKING" || st === "WAITING_INPUT" || st === "REVIEW";
  }).length;

  return (
    <div className="cc-studio-wrap">
      <div className="cc-studio-bar">
        <span className="cc-studio-meta">
          {locale === "ar"
            ? `${activeSeats.length} مقعداً نشطاً (${busyCount} منهم لديهم مهام جارية أو بانتظار المراجعة)`
            : `${activeSeats.length} active seats (${busyCount} working or in review)`}
        </span>
        <span className="cc-studio-hint">
          {locale === "ar"
            ? "انقر على أي مكتب لفتح فاحص الوكيل ومحادثته وتقدم مهمته"
            : "Select any desk to inspect that agent's task, diff, and live chat"}
        </span>
      </div>

      <div className="cc-studio-canvas-shell">
        <svg
          className="cc-studio-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={
            locale === "ar"
              ? "غرفة الفريق الحية وتوزيع الوكلاء حول المدير العام"
              : "Live team studio showing agent desks around the Executive GM"
          }
        >
          <rect
            x={16}
            y={16}
            width={width - 32}
            height={height - 32}
            rx={24}
            fill="var(--card)"
            stroke="var(--border)"
            strokeWidth={1.5}
          />
          <ellipse
            cx={cx}
            cy={cy}
            rx={340}
            ry={178}
            fill="none"
            stroke="var(--border)"
            strokeDasharray="6 6"
            opacity={0.7}
          />

          {/* Connection lines from GM to crew desks */}
          {positions.map(({ seat, x, y }) => {
            const live = computeSeatLiveState(seat, tasks, subtasks, threadsById);
            const active = live.status !== "IDLE";
            return (
              <line
                key={`line-${seat.id}`}
                x1={cx}
                y1={cy}
                x2={x}
                y2={y}
                stroke={active ? STATUS_BADGE_COLORS[live.status] : "var(--border)"}
                strokeWidth={active ? 2 : 1}
                opacity={active ? 0.55 : 0.4}
              />
            );
          })}

          {/* Crew desks */}
          {positions.map(({ seat, seatNumber, x, y }) => {
            const live = computeSeatLiveState(seat, tasks, subtasks, threadsById);
            const badgeColor = STATUS_BADGE_COLORS[live.status];
            const selected = selectedSeatId === seat.id;
            const useNumber = crew.length > 14;
            const displayName = useNumber
              ? `#${seatNumber} ${shortLabel(seat.name, 10)}`
              : shortLabel(seat.name, 16);
            const statusText =
              locale === "ar" ? STATUS_TEXT_AR[live.status] : STATUS_TEXT_EN[live.status];

            return (
              <g
                key={seat.id}
                transform={`translate(${x}, ${y})`}
                className="cc-studio-desk"
                role="button"
                tabIndex={0}
                aria-label={`${seat.name}, ${seat.role}, ${statusText}, ${live.progressPct}%`}
                onClick={() => onSelectSeat(seat, live.activeTask)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectSeat(seat, live.activeTask);
                  }
                }}
              >
                <rect
                  x={-72}
                  y={-44}
                  width={144}
                  height={98}
                  rx={14}
                  fill="var(--canvas, var(--background))"
                  stroke={selected ? "var(--primary, #6448a8)" : badgeColor}
                  strokeWidth={selected ? 2.5 : 1.25}
                />
                <AvatarShape kind={seat.avatarKind} color={seat.color} hat={seat.hat} />
                {live.status === "BLOCKED" ? (
                  <g transform="translate(26, -24)">
                    <circle r={9} fill="#ef4444" />
                    <text
                      textAnchor="middle"
                      y={4}
                      fontSize={12}
                      fontWeight={700}
                      fill="#ffffff"
                    >
                      !
                    </text>
                  </g>
                ) : null}
                <text
                  x={0}
                  y={19}
                  textAnchor="middle"
                  fontSize={12}
                  fontWeight={600}
                  fill="var(--foreground)"
                >
                  {displayName}
                </text>
                <text
                  x={0}
                  y={33}
                  textAnchor="middle"
                  fontSize={10}
                  fill={badgeColor}
                  fontWeight={600}
                >
                  {statusText}{" "}
                  <tspan direction="ltr" unicodeBidi="isolate">
                    ({live.progressPct}%)
                  </tspan>
                </text>
                <rect
                  x={-52}
                  y={42}
                  width={104}
                  height={5}
                  rx={2.5}
                  fill="var(--border)"
                />
                <rect
                  x={-52}
                  y={42}
                  width={Math.round((104 * live.progressPct) / 100)}
                  height={5}
                  rx={2.5}
                  fill={badgeColor}
                />
              </g>
            );
          })}

          {/* Center Executive GM desk */}
          {gm ? (
            <g
              transform={`translate(${cx}, ${cy})`}
              className="cc-studio-desk"
              role="button"
              tabIndex={0}
              aria-label={`${gm.name} (${gm.role})`}
              onClick={() => onSelectSeat(gm, null)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectSeat(gm, null);
                }
              }}
            >
              <circle
                r={76}
                fill="var(--canvas, var(--background))"
                stroke="var(--primary, #6448a8)"
                strokeWidth={2.5}
              />
              <AvatarShape kind={gm.avatarKind} color={gm.color} hat="crown" />
              <text
                x={0}
                y={24}
                textAnchor="middle"
                fontSize={13}
                fontWeight={700}
                fill="var(--foreground)"
              >
                {gm.name}
              </text>
              <text
                x={0}
                y={40}
                textAnchor="middle"
                fontSize={10}
                fill="var(--muted-foreground)"
              >
                {locale === "ar" ? "المدير العام الموحّد" : "Single Portfolio GM"}
              </text>
            </g>
          ) : null}
        </svg>
      </div>

      {/* Accessible flat roster strip paired directly with the SVG room */}
      <div className="cc-studio-cards">
        {activeSeats.map((seat) => {
          const live = computeSeatLiveState(seat, tasks, subtasks, threadsById);
          const isProjectSeat = seat.scope === "project" && Boolean(seat.projectId);
          const projName = seat.projectId ? projectNameById.get(seat.projectId) ?? seat.projectId : "";
          const isGmHired = seat.hiredBy === "gm" || seat.hiredBy === "executive_gm";
          const canRetire =
            isProjectSeat &&
            onRetireSeat &&
            live.status !== "WORKING" &&
            live.status !== "REVIEW";
          return (
            <div
              key={`card-${seat.id}`}
              className={
                selectedSeatId === seat.id
                  ? "cc-seat-strip cc-seat-strip-active"
                  : "cc-seat-strip"
              }
            >
              <button
                type="button"
                className="cc-seat-strip-btn"
                onClick={() => onSelectSeat(seat, live.activeTask)}
              >
                <span
                  className="cc-seat-dot"
                  style={{ backgroundColor: STATUS_BADGE_COLORS[live.status] }}
                  aria-hidden="true"
                />
                <span className="cc-seat-strip-copy">
                  <span className="cc-seat-strip-name">
                    {seat.name} — {seat.role}
                  </span>
                  <span className="cc-seat-strip-target">
                    {live.activeTask
                      ? `${shortLabel(live.activeTask.title, 42)} (${live.progressPct}%)`
                      : locale === "ar"
                        ? "لا توجد مهمة مسندة حالياً"
                        : "No active task assigned"}
                  </span>
                </span>
              </button>
              <div className="cc-row-actions">
                {isProjectSeat ? (
                  <span className="cc-meta-chip">
                    {locale === "ar" ? `خاص بـ ${projName}` : projName}
                  </span>
                ) : null}
                {isProjectSeat && isGmHired ? (
                  <span className="cc-tone-pill cc-tone-primary">
                    {locale === "ar" ? "توظيف GM" : "GM hired"}
                  </span>
                ) : null}
                <span className="cc-meta-chip">
                  {locale === "ar" ? STATUS_TEXT_AR[live.status] : STATUS_TEXT_EN[live.status]}
                </span>
                {canRetire ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger"
                    onClick={() => onRetireSeat(seat)}
                  >
                    {locale === "ar" ? "تقاعد" : "Retire"}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {retiredSeats.length > 0 ? (
        <details className="cc-retired-drawer">
          <summary className="cc-subgroup-title">
            {locale === "ar"
              ? `وكلاء متقاعدون (${retiredSeats.length})`
              : `Retired agents (${retiredSeats.length})`}
          </summary>
          <div className="cc-accordion-list">
            {retiredSeats.map((seat) => (
              <div key={seat.id} className="cc-seat-row-compact cc-seat-row-retired">
                <div className="cc-row-between">
                  <div className="cc-chip-row cc-grow">
                    <span className="cc-seat-dot" style={{ backgroundColor: seat.color }} />
                    <strong className="cc-item-title">{seat.name}</strong>
                    <span className="cc-meta-chip">{seat.role}</span>
                    {seat.retireReason ? (
                      <span className="cc-item-notes">{seat.retireReason}</span>
                    ) : null}
                  </div>
                  {onReactivateSeat ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-primary"
                      onClick={() => onReactivateSeat(seat)}
                    >
                      {locale === "ar" ? "إعادة تفعيل" : "Reactivate"}
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
