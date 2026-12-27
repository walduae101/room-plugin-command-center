import { useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  buildExecutivePortfolioSummary,
  buildLiveExecutiveFollowUps,
  type ExecutiveFollowUpItem,
  type ExecutiveFollowUpLens,
} from "../shared/executive-followups";
import {
  resolveTextDir,
  type BoardLocale,
  type BoardSnapshot,
  type ExecutiveCustomFollowUp,
} from "../shared/ui-model";

type ExecutiveLiveFollowUpsProps = {
  snapshot: BoardSnapshot;
  projectActivityById?: ReadonlyMap<string, number>;
  locale: BoardLocale;
  disabled?: boolean;
  onSendPrompt: (item: {
    prompt: string;
    label: string;
    projectId?: string | null;
  }) => Promise<void>;
  onSaveCustomFollowUps: (items: ExecutiveCustomFollowUp[]) => Promise<void>;
  onQuickIgnite?: (projectId: string) => Promise<void>;
};

const LENSES_AR: Array<{ id: ExecutiveFollowUpLens; label: string }> = [
  { id: "smart", label: "مقترح الآن" },
  { id: "progress", label: "تقدّم وعوائق" },
  { id: "inactive", label: "خاملة وبلا هدف" },
  { id: "vision", label: "رؤية طويلة المدى" },
];

const LENSES_EN: Array<{ id: ExecutiveFollowUpLens; label: string }> = [
  { id: "smart", label: "Smart Mix" },
  { id: "progress", label: "Progress" },
  { id: "inactive", label: "Dormant" },
  { id: "vision", label: "Vision" },
];

/**
 * Real-time, zero-cost, customizable follow-up deck docked inside the Golden
 * Executive GM boardroom. Updates reactively whenever `snapshot` changes so
 * resolved blockers disappear instantly and dormant/goalless projects stay visible.
 */
export function ExecutiveLiveFollowUps({
  snapshot,
  projectActivityById,
  locale,
  disabled = false,
  onSendPrompt,
  onSaveCustomFollowUps,
  onQuickIgnite,
}: ExecutiveLiveFollowUpsProps) {
  const ar = locale === "ar";
  const [lens, setLens] = useState<ExecutiveFollowUpLens>("smart");
  const [collapsed, setCollapsed] = useState(false);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [sentId, setSentId] = useState<string | null>(null);
  const [savingCustom, setSavingCustom] = useState(false);

  const [customTitle, setCustomTitle] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [customCategory, setCustomCategory] =
    useState<ExecutiveCustomFollowUp["category"]>("vision");
  const [customPinned, setCustomPinned] = useState(true);

  const summary = useMemo(
    () => buildExecutivePortfolioSummary(snapshot, projectActivityById),
    [snapshot, projectActivityById],
  );
  const customFollowUps = snapshot.executiveCustomFollowUps ?? [];

  const items = useMemo(
    () =>
      buildLiveExecutiveFollowUps(snapshot, {
        locale,
        lens,
        projectActivityById,
        customFollowUps,
        dismissedIds,
      }),
    [snapshot, locale, lens, projectActivityById, customFollowUps, dismissedIds],
  );

  // Reset transient "sent" badge after 2s.
  useEffect(() => {
    if (!sentId) return;
    const timer = window.setTimeout(() => setSentId(null), 2_000);
    return () => window.clearTimeout(timer);
  }, [sentId]);

  const handleSend = async (item: ExecutiveFollowUpItem) => {
    if (disabled || sendingId) return;
    setSendingId(item.id);
    try {
      await onSendPrompt({
        prompt: item.prompt,
        label: item.title,
        projectId: item.projectId,
      });
      setSentId(item.id);
    } catch (err) {
      toast.error(String(err).slice(0, 120) || (ar ? "تعذّر إرسال الطلب" : "Failed to send prompt"));
    } finally {
      setSendingId(null);
    }
  };

  const handleDismissOrDelete = async (item: ExecutiveFollowUpItem) => {
    if (item.isCustom) {
      const rawId = item.id.replace(/^custom_/, "");
      const next = customFollowUps.filter((c) => c.id !== rawId);
      setSavingCustom(true);
      try {
        await onSaveCustomFollowUps(next);
      } catch (err) {
        toast.error(String(err).slice(0, 120) || (ar ? "تعذّر الحذف" : "Failed to delete"));
      } finally {
        setSavingCustom(false);
      }
      return;
    }
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
  };

  const handleTogglePinCustom = async (item: ExecutiveFollowUpItem) => {
    if (!item.isCustom) return;
    const rawId = item.id.replace(/^custom_/, "");
    const next = customFollowUps.map((c) =>
      c.id === rawId ? { ...c, pinned: !c.pinned } : c,
    );
    setSavingCustom(true);
    try {
      await onSaveCustomFollowUps(next);
    } catch (err) {
      toast.error(String(err).slice(0, 120) || (ar ? "تعذّر تحديث التثبيت" : "Failed to update pin"));
    } finally {
      setSavingCustom(false);
    }
  };

  const handleCreateCustom = async (e: FormEvent) => {
    e.preventDefault();
    const title = customTitle.trim();
    const prompt = customPrompt.trim();
    if (!title || !prompt || savingCustom) return;
    const nextItem: ExecutiveCustomFollowUp = {
      id: `cfu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      title: title.slice(0, 120),
      prompt: prompt.slice(0, 2000),
      category: customCategory,
      pinned: customPinned,
      createdAt: Date.now(),
    };
    setSavingCustom(true);
    try {
      await onSaveCustomFollowUps([nextItem, ...customFollowUps].slice(0, 12));
      setCustomTitle("");
      setCustomPrompt("");
      setShowCustomForm(false);
    } catch (err) {
      toast.error(String(err).slice(0, 120) || (ar ? "تعذّر حفظ البطاقة" : "Failed to save follow-up"));
    } finally {
      setSavingCustom(false);
    }
  };

  const lenses = ar ? LENSES_AR : LENSES_EN;
  const dormantCount = summary.dormantProjects.length;

  return (
    <section
      className={
        collapsed ? "cc-exec-followups-dock is-collapsed" : "cc-exec-followups-dock"
      }
      dir={ar ? "rtl" : "ltr"}
      aria-label={ar ? "المتابعات التنفيذية الحية" : "Live executive follow-ups"}
    >
      <div className="cc-exec-followups-head">
        <div className="cc-exec-followups-title-group">
          <span className="cc-exec-live-dot" aria-hidden="true" />
          <strong className="cc-exec-followups-title">
            {ar ? "المتابعات الحية" : "Live Follow-ups"}
          </strong>
          <span className="cc-meta-chip cc-exec-live-chip">
            {ar ? "محدّث لحظياً" : "Live"}
          </span>
          {dismissedIds.size > 0 ? (
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-exec-mini-btn"
              onClick={() => setDismissedIds(new Set())}
            >
              {ar ? "استعادة المخفية" : "Restore"}
            </button>
          ) : null}
        </div>

        <div className="cc-row-actions">
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-exec-mini-btn"
            aria-pressed={showCustomForm}
            disabled={savingCustom}
            onClick={() => {
              setCollapsed(false);
              setShowCustomForm((v) => !v);
            }}
          >
            {ar ? "+ مخصّص" : "+ Custom"}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-exec-mini-btn"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed
              ? ar
                ? "إظهار"
                : "Expand"
              : ar
                ? "طيّ"
                : "Collapse"}
          </button>
        </div>
      </div>

      {!collapsed ? (
        <div className="cc-exec-followups-body">
          <div
            className="cc-exec-lens-row"
            role="tablist"
            aria-label={ar ? "عدسات المتابعة التنفيذية" : "Executive follow-up lenses"}
          >
            {lenses.map((l) => {
              const isSelected = lens === l.id;
              const count =
                l.id === "inactive"
                  ? dormantCount
                  : l.id === "progress"
                    ? summary.activeProjects.length
                    : l.id === "vision"
                      ? summary.completedProjects.length + 1
                      : null;
              return (
                <button
                  key={l.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={
                    isSelected ? "cc-exec-lens-btn is-active" : "cc-exec-lens-btn"
                  }
                  onClick={() => setLens(l.id)}
                >
                  <span>{l.label}</span>
                  {count !== null && count > 0 ? (
                    <span className="cc-exec-lens-count cc-ltr-num">{count}</span>
                  ) : null}
                </button>
              );
            })}
          </div>

          {showCustomForm ? (
            <form
              className="cc-exec-fu-custom-form"
              onSubmit={(e) => void handleCreateCustom(e)}
            >
              <div className="cc-exec-fu-form-grid">
                <input
                  type="text"
                  className="cc-input"
                  dir="auto"
                  maxLength={120}
                  placeholder={ar ? "عنوان المتابعة المختصر..." : "Short title..."}
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                />
                <select
                  className="cc-input"
                  aria-label={ar ? "تصنيف المتابعة" : "Follow-up category"}
                  value={customCategory}
                  onChange={(e) =>
                    setCustomCategory(e.target.value as ExecutiveCustomFollowUp["category"])
                  }
                >
                  <option value="vision">{ar ? "رؤية طويلة المدى" : "Long-term vision"}</option>
                  <option value="inactive">{ar ? "مشاريع خاملة/بلا هدف" : "Dormant / no goal"}</option>
                  <option value="progress">{ar ? "تقدّم وعوائق" : "Progress & blockers"}</option>
                  <option value="custom">{ar ? "عام مخصّص" : "General custom"}</option>
                </select>
              </div>
              <textarea
                className="cc-textarea"
                rows={2}
                dir="auto"
                maxLength={2000}
                placeholder={
                  ar
                    ? "اكتب التوجيه الذي تريد إرساله للمدير التنفيذي بنقرة واحدة..."
                    : "Write the prompt to send to Executive GM in one click..."
                }
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
              />
              <div className="cc-row-between">
                <label className="cc-checkbox-row">
                  <input
                    type="checkbox"
                    checked={customPinned}
                    onChange={(e) => setCustomPinned(e.target.checked)}
                  />
                  <span>{ar ? "تثبيت في «مقترح الآن»" : "Pin to Smart Mix"}</span>
                </label>
                <div className="cc-row-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => setShowCustomForm(false)}
                  >
                    {ar ? "إلغاء" : "Cancel"}
                  </button>
                  <button
                    type="submit"
                    className="cc-btn cc-btn-sm cc-btn-gm-exec"
                    disabled={savingCustom || !customTitle.trim() || !customPrompt.trim()}
                  >
                    {savingCustom ? (ar ? "يحفظ..." : "Saving...") : ar ? "حفظ" : "Save"}
                  </button>
                </div>
              </div>
            </form>
          ) : null}

          {items.length === 0 ? (
            <p className="cc-empty-inline">
              {ar
                ? "لا توجد متابعات مطابقة لهذه العدسة حالياً."
                : "No follow-ups match this lens right now."}
            </p>
          ) : (
            <div className="cc-exec-fu-grid">
              {items.map((item) => {
                const isSending = sendingId === item.id;
                const isSent = sentId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`cc-exec-fu-card cc-exec-fu-${item.category}`}
                  >
                    <div className="cc-exec-fu-main">
                      <div className="cc-exec-fu-meta">
                        <span className="cc-exec-fu-badge">{item.badgeText}</span>
                        <span
                          className="cc-exec-fu-title"
                          dir={resolveTextDir(item.title, locale)}
                        >
                          {item.title}
                        </span>
                      </div>
                      <span
                        className="cc-exec-fu-sub"
                        dir={resolveTextDir(item.subtitle, locale)}
                      >
                        {item.subtitle}
                      </span>
                    </div>
                    <div className="cc-exec-fu-actions">
                      {onQuickIgnite && item.id.startsWith("inactive_proj_") && item.projectId ? (
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-exec-ignite-btn"
                          disabled={disabled || isSending}
                          onClick={() => {
                            const pid = item.projectId!;
                            setSendingId(item.id);
                            void onQuickIgnite(pid)
                              .then(() => setSentId(item.id))
                              .catch((err) => {
                                toast.error(String(err).slice(0, 120) || (ar ? "تعذّرت شرارة الانطلاق" : "Quick-Ignite failed"));
                              })
                              .finally(() => setSendingId(null));
                          }}
                        >
                          {ar ? "شرارة انطلاق" : "Quick-Ignite"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-exec-send-btn"
                        disabled={disabled || isSending}
                        onClick={() => void handleSend(item)}
                      >
                        {isSending
                          ? ar
                            ? "يرسل..."
                            : "Sending..."
                          : isSent
                            ? ar
                              ? "تم ✓"
                              : "Sent ✓"
                            : ar
                              ? "إرسال ↵"
                              : "Send ↵"}
                      </button>
                      {item.isCustom ? (
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-exec-icon-action"
                          aria-label={
                            item.pinned
                              ? ar
                                ? `إلغاء تثبيت ${item.title}`
                                : `Unpin ${item.title}`
                              : ar
                                ? `تثبيت ${item.title}`
                                : `Pin ${item.title}`
                          }
                          disabled={savingCustom}
                          onClick={() => void handleTogglePinCustom(item)}
                        >
                          {item.pinned ? "★" : "☆"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-exec-icon-action"
                        aria-label={
                          item.isCustom
                            ? ar
                              ? `حذف ${item.title}`
                              : `Delete ${item.title}`
                            : ar
                              ? `إخفاء ${item.title}`
                              : `Hide ${item.title}`
                        }
                        disabled={savingCustom}
                        onClick={() => void handleDismissOrDelete(item)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
