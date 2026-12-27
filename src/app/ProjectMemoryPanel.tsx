import { useEffect, useState } from "react";
import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import type { ProjectLesson, ProjectMemory } from "../shared/ui-model";
import { applySnapshot } from "./store";

type ProjectMemoryPanelProps = {
  projectId: string;
  memory: ProjectMemory | null;
  lessons?: readonly ProjectLesson[];
  locale: "ar" | "en";
};

/**
 * Brownfield Project Memory & Safety Checkpoint panel inside the Plan tab.
 * Lets the owner see absorbed prior Cloudroom chats, inspect/create a non-destructive
 * Git safety checkpoint, pin permanent project rules, and manage Playbook lessons.
 */
export function ProjectMemoryPanel({
  projectId,
  memory,
  lessons = [],
  locale,
}: ProjectMemoryPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const [syncing, setSyncing] = useState(false);
  const [savingRules, setSavingRules] = useState(false);
  const [checkpointBusy, setCheckpointBusy] = useState(false);
  const [rulesDraft, setRulesDraft] = useState(memory?.pinnedOwnerRules ?? "");
  const [antiDraft, setAntiDraft] = useState("");
  const [fixDraft, setFixDraft] = useState("");
  const [lessonBusy, setLessonBusy] = useState(false);

  useEffect(() => {
    setRulesDraft(memory?.pinnedOwnerRules ?? "");
  }, [projectId, memory?.pinnedOwnerRules]);

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await rpc.call("syncProjectMemory", { projectId, force: true });
      applySnapshot(res.snapshot);
      toast.success(
        ar
          ? `تم تحديث ذاكرة المشروع (${res.memory.sourceThreads.length} محادثة سابقة)`
          : `Project memory updated (${res.memory.sourceThreads.length} prior chats)`,
      );
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setSyncing(false);
    }
  };

  const handleCheckpoint = async () => {
    setCheckpointBusy(true);
    try {
      const res = await rpc.call("createProjectSafetyCheckpoint", {
        projectId,
        reason: "owner_manual",
      });
      applySnapshot(res.snapshot);
      if (res.ok) {
        toast.success(
          ar
            ? `تم حفظ نقطة استرجاع آمنة (${res.checkpointSha?.slice(0, 8) ?? ""})`
            : `Safety checkpoint saved (${res.checkpointSha?.slice(0, 8) ?? ""})`,
        );
      } else {
        toast.error(
          res.error ||
            (ar ? "تعذّر حفظ نقطة الاسترجاع" : "Could not save safety checkpoint"),
        );
      }
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setCheckpointBusy(false);
    }
  };

  const handleSaveRules = async () => {
    setSavingRules(true);
    try {
      const res = await rpc.call("updateProjectMemoryRules", {
        projectId,
        pinnedOwnerRules: rulesDraft,
      });
      applySnapshot(res.snapshot);
      toast.success(ar ? "تم حفظ قواعد المشروع الثابتة" : "Pinned project rules saved");
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setSavingRules(false);
    }
  };

  const handleAddLesson = async () => {
    const anti = antiDraft.trim();
    const fix = fixDraft.trim();
    if (!anti || !fix) return;
    setLessonBusy(true);
    try {
      const res = await rpc.call("addProjectLesson", {
        projectId,
        antiPattern: anti,
        fixPattern: fix,
        pinned: true,
      });
      applySnapshot(res.snapshot);
      setAntiDraft("");
      setFixDraft("");
      toast.success(ar ? "تمت إضافة الدرس إلى دليل المشروع" : "Lesson added to playbook");
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setLessonBusy(false);
    }
  };

  const chatCount = memory?.sourceThreads.length ?? 0;
  const achievedCount = memory?.achievedWork.length ?? 0;
  const hasAnyMemory =
    Boolean(memory) &&
    (chatCount > 0 ||
      achievedCount > 0 ||
      (memory?.userPreferences.length ?? 0) > 0 ||
      (memory?.doNotBreak.length ?? 0) > 0);

  return (
    <section
      className="cc-memory-panel"
      dir={ar ? "rtl" : "ltr"}
      aria-label={ar ? "ذاكرة المشروع ونقطة الاسترجاع" : "Project Memory & Safety Checkpoint"}
    >
      <div className="cc-row-between">
        <div className="cc-chip-row">
          <span className="cc-label">
            {ar ? "ذاكرة المشروع السابقة" : "Project memory"}
          </span>
          <span className="cc-meta-chip">
            {ar ? (
              <>
                تم استيعاب <span className="cc-ltr-num">{chatCount}</span> محادثة سابقة
              </>
            ) : (
              <>
                <span className="cc-ltr-num">{chatCount}</span> prior chats
              </>
            )}
          </span>
          {memory?.checkpointRef ? (
            <span className="cc-pill cc-stage-done">
              {ar ? "نقطة استرجاع آمنة: " : "Checkpoint: "}
              <span className="cc-ltr-num">{memory.checkpointSha?.slice(0, 8) ?? "saved"}</span>
            </span>
          ) : (
            <span className="cc-meta-chip">
              {ar ? "بدون نقطة استرجاع بعد" : "No checkpoint yet"}
            </span>
          )}
        </div>

        <div className="cc-row-actions">
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            disabled={checkpointBusy}
            onClick={() => void handleCheckpoint()}
          >
            {checkpointBusy
              ? ar
                ? "جاري الحفظ..."
                : "Saving..."
              : ar
                ? "حفظ نقطة استرجاع"
                : "Save checkpoint"}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-btn-primary"
            disabled={syncing}
            onClick={() => void handleSync()}
          >
            {syncing
              ? ar
                ? "جاري الاستيعاب..."
                : "Syncing..."
              : ar
                ? "تحديث الذاكرة من المحادثات"
                : "Refresh from chats"}
          </button>
        </div>
      </div>

      <div className="cc-field-group">
        <label htmlFor={`cc-pinned-rules-${projectId}`} className="cc-label">
          {ar
            ? "قواعد وتفضيلات ثابتة للمشروع (ممنوع مخالفتها أو إعادة كتابتها)"
            : "Pinned project rules & preferences (must never be broken)"}
        </label>
        <textarea
          id={`cc-pinned-rules-${projectId}`}
          className="cc-input cc-memory-textarea"
          rows={2}
          dir="auto"
          placeholder={
            ar
              ? "مثال: لا تعد كتابة نظام الدفع الحالي، استخدم نفس تصميم الشريط الجانبي..."
              : "Example: Do not rewrite existing auth flow; keep current sidebar design..."
          }
          value={rulesDraft}
          onChange={(e) => setRulesDraft(e.target.value)}
        />
        <div className="cc-row-actions">
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            disabled={savingRules || rulesDraft === (memory?.pinnedOwnerRules ?? "")}
            onClick={() => void handleSaveRules()}
          >
            {savingRules
              ? ar
                ? "جاري الحفظ..."
                : "Saving..."
              : ar
                ? "حفظ القواعد"
                : "Save rules"}
          </button>
        </div>
      </div>

      {hasAnyMemory && memory ? (
        <details className="cc-calm-details">
          <summary className="cc-calm-summary">
            <span className="cc-calm-summary-text">
              {ar ? (
                <>
                  تفاصيل الذاكرة (إنجازات: <span className="cc-ltr-num">{achievedCount}</span>، تفضيلات:{" "}
                  <span className="cc-ltr-num">{memory.userPreferences.length}</span>، محادثات:{" "}
                  <span className="cc-ltr-num">{chatCount}</span>)
                </>
              ) : (
                <>
                  Memory details (<span className="cc-ltr-num">{achievedCount}</span> achieved,{" "}
                  <span className="cc-ltr-num">{memory.userPreferences.length}</span> prefs,{" "}
                  <span className="cc-ltr-num">{chatCount}</span> chats)
                </>
              )}
            </span>
          </summary>
          <div className="cc-calm-details-body cc-section-block">
            <div className="cc-memory-section-grid">
              {memory.achievedWork.length > 0 ? (
                <div className="cc-memory-col">
                  <span className="cc-label">{ar ? "ما تم إنجازه سابقاً" : "Already achieved"}</span>
                  <ul className="cc-memory-list">
                    {memory.achievedWork.map((item, idx) => (
                      <li key={idx} dir="auto">{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {memory.userPreferences.length > 0 ? (
                <div className="cc-memory-col">
                  <span className="cc-label">{ar ? "تفضيلات وطلبات سابقة" : "Prior preferences & requests"}</span>
                  <ul className="cc-memory-list">
                    {memory.userPreferences.map((item, idx) => (
                      <li key={idx} dir="auto">{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {memory.doNotBreak.length > 0 ? (
                <div className="cc-memory-col">
                  <span className="cc-label">{ar ? "ممنوع كسره أو استبداله" : "Do not break"}</span>
                  <ul className="cc-memory-list">
                    {memory.doNotBreak.map((item, idx) => (
                      <li key={idx} dir="auto">{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {memory.architectureNotes.length > 0 ? (
                <div className="cc-memory-col">
                  <span className="cc-label">{ar ? "البنية والقواعد الفنية" : "Architecture notes"}</span>
                  <ul className="cc-memory-list">
                    {memory.architectureNotes.map((item, idx) => (
                      <li key={idx} dir="auto">{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>

            {memory.sourceThreads.length > 0 ? (
              <div className="cc-section-block">
                <span className="cc-label">{ar ? "المحادثات المستوعبة" : "Absorbed prior chats"}</span>
                <div className="cc-chip-row">
                  {memory.sourceThreads.map((t) => (
                    <button
                      key={t.threadId}
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() => navigate.toThread(t.threadId, { split: true })}
                    >
                      <span dir="auto">{t.title}</span>
                      <span className="cc-meta-chip cc-ltr-num">{t.messageCount}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </details>
      ) : (
        <p className="cc-item-notes">
          {ar
            ? "انقر «تحديث الذاكرة من المحادثات» لاستيعاب ما أُنجز وتفضيلاتك السابقة تلقائياً قبل بدء العمل."
            : "Click \"Refresh from chats\" to absorb completed work and preferences before starting."}
        </p>
      )}

      <details className="cc-calm-details" open={lessons.length > 0}>
        <summary className="cc-calm-summary">
          <span className="cc-calm-summary-text">
            {ar ? (
              <>
                دليل الدروس المستفادة (<span className="cc-ltr-num">{lessons.length}</span>)
              </>
            ) : (
              <>
                Project playbook lessons (<span className="cc-ltr-num">{lessons.length}</span>)
              </>
            )}
          </span>
        </summary>
        <div className="cc-calm-details-body cc-section-block">
          {lessons.length > 0 ? (
            <div className="cc-playbook-list">
              {lessons.slice(0, 8).map((lesson) => (
                <div key={lesson.id} className="cc-playbook-row">
                  <div className="cc-playbook-copy">
                    <div className="cc-chip-row">
                      <span className="cc-meta-chip">{lesson.triggerKind}</span>
                      <span className="cc-meta-chip">
                        {ar ? "تكرر: " : "Hits: "}
                        <span className="cc-ltr-num">{lesson.hitCount}</span>
                      </span>
                      {lesson.pinned ? (
                        <span className="cc-pill cc-stage-done">
                          {ar ? "مثبّت" : "Pinned"}
                        </span>
                      ) : null}
                    </div>
                    <div className="cc-item-notes" dir="auto">
                      <strong>{ar ? "تجنّب: " : "Avoid: "}</strong>
                      {lesson.antiPattern}
                    </div>
                    <div className="cc-item-notes" dir="auto">
                      <strong>{ar ? "الحل: " : "Fix: "}</strong>
                      {lesson.fixPattern}
                    </div>
                  </div>
                  <div className="cc-row-actions">
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() =>
                        void rpc
                          .call("toggleProjectLessonPin", {
                            id: lesson.id,
                            pinned: !lesson.pinned,
                          })
                          .then((res) => applySnapshot(res.snapshot))
                      }
                    >
                      {lesson.pinned ? (ar ? "إلغاء التثبيت" : "Unpin") : (ar ? "تثبيت" : "Pin")}
                    </button>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-danger"
                      onClick={() =>
                        void rpc
                          .call("deleteProjectLesson", { id: lesson.id })
                          .then((res) => applySnapshot(res.snapshot))
                      }
                    >
                      {ar ? "حذف" : "Delete"}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="cc-item-notes">
              {ar
                ? "تُضاف الدروس تلقائياً عند رفض المراجع أو فشل التحقق أو اكتشاف حلقة مفرغة."
                : "Lessons are captured automatically on critic revisions, harness failures, and loop guards."}
            </p>
          )}

          <div className="cc-playbook-form">
            <input
              type="text"
              className="cc-input"
              dir="auto"
              aria-label={ar ? "الخطأ الذي يجب تجنّبه" : "Anti-pattern to avoid"}
              placeholder={ar ? "تجنّب: ..." : "Avoid: ..."}
              value={antiDraft}
              onChange={(e) => setAntiDraft(e.target.value)}
            />
            <input
              type="text"
              className="cc-input"
              dir="auto"
              aria-label={ar ? "الحل المعتمد" : "Verified fix pattern"}
              placeholder={ar ? "الحل: ..." : "Fix: ..."}
              value={fixDraft}
              onChange={(e) => setFixDraft(e.target.value)}
            />
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary"
              disabled={lessonBusy || !antiDraft.trim() || !fixDraft.trim()}
              onClick={() => void handleAddLesson()}
            >
              {lessonBusy ? (ar ? "جاري الإضافة..." : "Adding...") : (ar ? "إضافة درس" : "Add lesson")}
            </button>
          </div>
        </div>
      </details>
    </section>
  );
}
