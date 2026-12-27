import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  CC_SOUND_SAMPLES,
  SOUND_VOLUME_MAX,
  playCcAwarenessSound,
  unlockCcAudioContext,
  type CcAwarenessKind,
  type CcSoundKind,
} from "../shared/sound-catalog";
import {
  dismissAwarenessBanner,
  markAllNotificationsRead,
  markNotificationRead,
  setSnoozeMinutes,
  updateAwarenessPrefs,
  useAwareness,
  type AwarenessNotificationItem,
} from "./notifications-store";
import { ProjectAvatar } from "./ProjectAvatar";

type NotificationCenterProps = {
  locale: "ar" | "en";
  onOpenItem: (item: AwarenessNotificationItem) => void;
  pendingItems?: readonly AwarenessNotificationItem[];
};

function kindLabel(kind: CcAwarenessKind, ar: boolean): string {
  if (kind === "takeover") return ar ? "تولّي حي مطلوب" : "Takeover needed";
  if (kind === "interaction") return ar ? "موافقة أداة فورية" : "Tool approval";
  if (kind === "escalation") return ar ? "تصعيد عاجل L3" : "Urgent L3";
  if (kind === "milestone") return ar ? "معلم مكتمل" : "Milestone";
  if (kind === "team") return ar ? "تحديث فريق" : "Team";
  if (kind === "harness") return ar ? "مُنسّق النماذج" : "Smart Harness";
  return ar ? "جاهزة للاعتماد" : "Approval";
}

function kindToneClass(kind: CcAwarenessKind): string {
  if (kind === "escalation" || kind === "takeover") return "cc-tone-error";
  if (kind === "harness") return "cc-tone-warning";
  if (kind === "milestone" || kind === "team") return "cc-tone-success";
  return "cc-tone-primary";
}

function formatRelativeTime(ts: number, ar: boolean): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return ar ? "الآن" : "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return ar ? `قبل ${min}د` : `${min}m ago`;
  const hr = Math.floor(min / 60);
  return ar ? `قبل ${hr}س` : `${hr}h ago`;
}

function BellIcon({ muted }: { muted: boolean }) {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      {muted ? <line x1="3" y1="3" x2="21" y2="21" /> : null}
    </svg>
  );
}

/**
 * Compact header Inbox Popover + Sound Selector for Command Center awareness.
 */
export function AwarenessBellPopover({
  locale,
  onOpenItem,
  pendingItems = [],
}: NotificationCenterProps) {
  const ar = locale === "ar";
  const { items, prefs } = useAwareness();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"inbox" | "sounds">("inbox");

  const pendingTaskIds = new Set(
    pendingItems.map((p) => p.taskId).filter((id): id is string => Boolean(id)),
  );
  const pendingIds = new Set(pendingItems.map((p) => p.id));
  const mergedEphemeral = items.filter(
    (i) => !pendingIds.has(i.id) && (!i.taskId || !pendingTaskIds.has(i.taskId)),
  );
  const displayItems = [...pendingItems, ...mergedEphemeral];
  const unreadEphemeral = mergedEphemeral.filter((i) => !i.read).length;
  const unreadCount = pendingItems.length + unreadEphemeral;
  const snoozeRemainingMin =
    prefs.mutedUntilMs && prefs.mutedUntilMs > Date.now()
      ? Math.max(1, Math.ceil((prefs.mutedUntilMs - Date.now()) / 60_000))
      : 0;
  const isMuted = !prefs.enabled || snoozeRemainingMin > 0;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={
            unreadCount > 0 ? "cc-bell-btn cc-attention-pulse" : "cc-bell-btn"
          }
          aria-label={
            ar
              ? `مركز الإشعارات${unreadCount > 0 ? ` (${unreadCount} غير مقروء)` : ""}`
              : `Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ""}`
          }
        >
          <BellIcon muted={isMuted} />
          {unreadCount > 0 ? (
            <span className="cc-nav-badge cc-ltr-num">{unreadCount}</span>
          ) : null}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="cc-bell-popover"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          dir={ar ? "rtl" : "ltr"}
        >
          <div className="cc-bell-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              className="cc-btn cc-btn-sm"
              aria-selected={tab === "inbox"}
              aria-pressed={tab === "inbox"}
              onClick={() => setTab("inbox")}
            >
              {ar ? `الإشعارات (${displayItems.length})` : `Inbox (${displayItems.length})`}
            </button>
            <button
              type="button"
              role="tab"
              className="cc-btn cc-btn-sm"
              aria-selected={tab === "sounds"}
              aria-pressed={tab === "sounds"}
              onClick={() => setTab("sounds")}
            >
              {ar ? "الأصوات" : "Sounds"}
            </button>
          </div>

          {tab === "inbox" ? (
            <div className="cc-bell-pane">
              <div className="cc-row-between cc-bell-actions">
                <div className="cc-chip-row">
                  {snoozeRemainingMin > 0 ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() => setSnoozeMinutes(null)}
                    >
                      {ar
                        ? `إلغاء الكتم (${snoozeRemainingMin}د)`
                        : `Unmute (${snoozeRemainingMin}m)`}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => setSnoozeMinutes(30)}
                      >
                        {ar ? "كتم 30د" : "Mute 30m"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => setSnoozeMinutes(60)}
                      >
                        {ar ? "كتم 1س" : "Mute 1h"}
                      </button>
                    </>
                  )}
                </div>
                {unreadEphemeral > 0 ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => markAllNotificationsRead()}
                  >
                    {ar ? "تحديد الكل كمقروء" : "Mark all read"}
                  </button>
                ) : null}
              </div>

              {displayItems.length === 0 ? (
                <p className="cc-empty-inline">
                  {ar
                    ? "لا توجد إشعارات جديدة حالياً."
                    : "No recent notifications yet."}
                </p>
              ) : (
                <div className="cc-notif-list">
                  {displayItems.map((item) => {
                    const isPending = pendingIds.has(item.id);
                    return (
                    <button
                      key={item.id}
                      type="button"
                      className={
                        !isPending && item.read ? "cc-notif-item cc-notif-read" : "cc-notif-item"
                      }
                      onClick={() => {
                        if (!isPending) markNotificationRead(item.id);
                        setOpen(false);
                        onOpenItem(item);
                      }}
                    >
                      <div className="cc-notif-head">
                        <div className="cc-chip-row">
                          {item.projectId ? (
                            <ProjectAvatar
                              projectId={item.projectId}
                              name={item.projectName}
                              size="xs"
                            />
                          ) : null}
                          <span className={`cc-tone-pill ${kindToneClass(item.kind)}`}>
                            {kindLabel(item.kind, ar)}
                          </span>
                          {isPending ? (
                            <span className="cc-bell-pending-tag">
                              {ar ? "معلّق الآن" : "Active"}
                            </span>
                          ) : null}
                          <span className="cc-meta-chip">{item.projectName}</span>
                        </div>
                        <span className="cc-prog-caption cc-ltr-num">
                          {formatRelativeTime(item.createdAt, ar)}
                        </span>
                      </div>
                      <strong className="cc-notif-title">{item.title}</strong>
                      {item.reason ? (
                        <span className="cc-notif-reason">{item.reason}</span>
                      ) : null}
                    </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="cc-bell-pane cc-sound-controls">
              <div className="cc-row-between">
                <strong className="cc-item-title">
                  {ar ? "صوت مركز القيادة" : "Command Center audio"}
                </strong>
                <button
                  type="button"
                  role="switch"
                  className="cc-btn cc-btn-sm"
                  aria-checked={prefs.enabled}
                  aria-pressed={prefs.enabled}
                  onClick={() => {
                    unlockCcAudioContext();
                    updateAwarenessPrefs({ enabled: !prefs.enabled });
                  }}
                >
                  {prefs.enabled ? (ar ? "مفعّل" : "On") : ar ? "مكتوم" : "Off"}
                </button>
              </div>

              <div className="cc-field">
                <label className="cc-label" htmlFor="cc-sound-vol">
                  {ar ? "مستوى الصوت: " : "Volume: "}
                  <span className="cc-ltr-num">{prefs.volume}%</span>
                </label>
                <input
                  id="cc-sound-vol"
                  type="range"
                  min={0}
                  max={SOUND_VOLUME_MAX}
                  step={5}
                  value={prefs.volume}
                  className="cc-range"
                  onChange={(e) =>
                    updateAwarenessPrefs({ volume: Number(e.target.value) })
                  }
                />
              </div>

              {(
                [
                  [
                    "approval",
                    "approvalSample",
                    ar ? "جاهزة للاعتماد" : "Approval ready",
                  ],
                  [
                    "escalation",
                    "escalationSample",
                    ar ? "تصعيد عاجل L3" : "Urgent escalation L3",
                  ],
                  [
                    "milestone",
                    "milestoneSample",
                    ar ? "معلم / فريق" : "Milestone / team",
                  ],
                ] as Array<[CcSoundKind, "approvalSample" | "escalationSample" | "milestoneSample", string]>
              ).map(([soundKind, prefKey, label]) => (
                <div key={soundKind} className="cc-sound-row">
                  <label className="cc-label" htmlFor={`cc-sample-${soundKind}`}>
                    {label}
                  </label>
                  <div className="cc-sound-row-controls">
                    <select
                      id={`cc-sample-${soundKind}`}
                      className="cc-select cc-grow"
                      value={prefs[prefKey]}
                      onChange={(e) => {
                        const nextId = Number(e.target.value);
                        unlockCcAudioContext();
                        const nextPrefs = { ...prefs, [prefKey]: nextId };
                        updateAwarenessPrefs({ [prefKey]: nextId });
                        playCcAwarenessSound(soundKind, {
                          force: true,
                          prefs: nextPrefs,
                        });
                      }}
                    >
                      {CC_SOUND_SAMPLES[soundKind].map((sample) => (
                        <option key={sample.id} value={sample.id}>
                          #{sample.id} — {ar ? sample.name : sample.nameEn}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      aria-label={ar ? `تجربة صوت ${label}` : `Test ${label}`}
                      onClick={() => {
                        unlockCcAudioContext();
                        playCcAwarenessSound(soundKind, { force: true, prefs });
                      }}
                    >
                      ▶
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * Clickable top awareness banner shown immediately below the topbar whenever a
 * new approval, L3 escalation, milestone completion, or team event arrives.
 */
export function AwarenessTopBanner({ locale, onOpenItem }: NotificationCenterProps) {
  const ar = locale === "ar";
  const { bannerItem } = useAwareness();
  if (!bannerItem) return null;

  return (
    <div
      className={`cc-awareness-banner ${kindToneClass(bannerItem.kind)}`}
      role="status"
      aria-live="polite"
    >
      <div className="cc-awareness-copy">
        {bannerItem.projectId ? (
          <ProjectAvatar
            projectId={bannerItem.projectId}
            name={bannerItem.projectName}
            size="xs"
          />
        ) : null}
        <span className={`cc-tone-pill ${kindToneClass(bannerItem.kind)}`}>
          {kindLabel(bannerItem.kind, ar)}
        </span>
        <strong className="cc-awareness-title">{bannerItem.title}</strong>
        {bannerItem.reason ? (
          <span className="cc-awareness-reason">{bannerItem.reason}</span>
        ) : null}
      </div>
      <div className="cc-row-actions">
        <button
          type="button"
          className="cc-btn cc-btn-sm cc-btn-primary"
          onClick={() => {
            markNotificationRead(bannerItem.id);
            onOpenItem(bannerItem);
          }}
        >
          {ar ? "فحص الآن" : "Inspect"}
        </button>
        <button
          type="button"
          className="cc-btn cc-btn-sm"
          aria-label={ar ? "إخفاء التنبيه" : "Dismiss alert"}
          onClick={() => dismissAwarenessBanner()}
        >
          ×
        </button>
      </div>
    </div>
  );
}
