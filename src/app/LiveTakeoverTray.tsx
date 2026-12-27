import { useState } from "react";
import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  TAKEOVER_KIND_LABELS_AR,
  TAKEOVER_KIND_LABELS_EN,
  buildClientFallbackInteractionUiSpec,
  resolveTextDir,
  type PendingInteractionSummary,
  type TakeoverSession,
} from "../shared/ui-model";
import { GenerativeInteractionRenderer } from "./GenerativeInteractionRenderer";
import { applySnapshot } from "./store";

type LiveTakeoverTrayProps = {
  pendingInteractions: readonly PendingInteractionSummary[];
  takeovers: readonly TakeoverSession[];
  locale: "ar" | "en";
  onInspectTask: (taskId: string) => void;
};

/**
 * Unified Live Takeover & Pending Tool/Computer-Use Approvals Tray.
 * Extracted from DeskMonitor for modularity (zero-zod, RTL/LTR compliant, 0-9 numerals).
 */
export function LiveTakeoverTray({
  pendingInteractions,
  takeovers,
  locale,
  onInspectTask,
}: LiveTakeoverTrayProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const [takeoverNotes, setTakeoverNotes] = useState<Record<string, string>>({});
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string[]>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  if (pendingInteractions.length === 0 && takeovers.length === 0) {
    return null;
  }

  const handleRespondInteraction = async (
    item: PendingInteractionSummary,
    decision?: string,
  ) => {
    setBusyKey(`int_${item.id}`);
    try {
      const answers =
        item.category === "user_question"
          ? Object.fromEntries(
              item.questions.map((q) => {
                const key = `${item.id}_${q.id}`;
                const draft = (questionDrafts[key] ?? "").trim();
                const picked = selectedOptions[key] ?? [];
                return [
                  q.id,
                  {
                    selected: picked,
                    ...(draft ? { freeText: draft } : {}),
                  },
                ];
              }),
            )
          : undefined;
      if (item.category === "user_question" && answers) {
        const hasAnyAnswer = Object.values(answers).some(
          (a) => a.selected.length > 0 || Boolean(a.freeText),
        );
        if (!hasAnyAnswer) {
          toast.warning(
            ar
              ? "اختر إجابة واحدة على الأقل أو اكتب ردّك قبل الإرسال"
              : "Pick an option or enter a reply before sending",
          );
          setBusyKey(null);
          return;
        }
      }
      const res = await rpc.call("respondPendingInteraction", {
        threadId: item.threadId,
        interactionId: item.id,
        category: item.category,
        ...(decision ? { decision } : {}),
        ...(answers ? { answers } : {}),
      });
      applySnapshot(res.snapshot);
      toast.success(ar ? "تم إرسال قرارك للجلسة فوراً" : "Decision sent to thread");
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenTakeover = async (session: TakeoverSession) => {
    setBusyKey(`tko_open_${session.id}`);
    try {
      const res = await rpc.call("markTakeoverHumanActive", {
        takeoverId: session.id,
      });
      applySnapshot(res.snapshot);
      if (res.threadId && !res.threadId.startsWith("detached_")) {
        navigate.toThread(res.threadId, { split: true });
      }
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusyKey(null);
    }
  };

  const handleResumeTakeover = async (session: TakeoverSession) => {
    setBusyKey(`tko_resume_${session.id}`);
    try {
      const res = await rpc.call("resumeTaskFromTakeover", {
        takeoverId: session.id,
        ownerNote: (takeoverNotes[session.id] ?? "").trim(),
      });
      applySnapshot(res.snapshot);
      setTakeoverNotes((prev) => ({ ...prev, [session.id]: "" }));
      toast.success(
        ar
          ? "تمت إعادة التحكم للوكيل في نفس الجلسة"
          : "Control handed back to agent",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="cc-takeover-tray">
      {pendingInteractions.map((item) => {
        const busy = busyKey === `int_${item.id}`;
        return (
          <article key={item.id} className="cc-interaction-card">
            <div className="cc-row-between">
              <div className="cc-chip-row">
                <span className="cc-auto-status cc-stage-gm-review">
                  {item.category === "computer_use_approval"
                    ? ar
                      ? "موافقة Computer Use"
                      : "Computer Use approval"
                    : item.category === "provider_approval"
                      ? ar
                        ? "موافقة أداة / أمر"
                        : "Tool approval"
                      : item.category === "user_question"
                        ? ar
                          ? "سؤال مباشر"
                          : "Agent question"
                        : ar
                          ? "إجراء إضافة"
                          : "Plugin action"}
                </span>
                {item.taskTitle ? (
                  <span className="cc-meta-chip" dir={resolveTextDir(item.taskTitle, locale)}>
                    {item.taskTitle}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => navigate.toThread(item.threadId, { split: true })}
              >
                {ar ? "فتح الجلسة" : "Open thread"}
              </button>
            </div>
            <strong className="cc-item-title" dir={resolveTextDir(item.title, locale)}>
              {item.title}
            </strong>
            {item.detail ? (
              <GenerativeInteractionRenderer
                spec={buildClientFallbackInteractionUiSpec({
                  title: item.title,
                  summary: item.detail,
                  locale,
                  ...(item.category === "provider_approval" || item.category === "computer_use_approval"
                    ? {
                        codeSnippet: {
                          title: ar ? "تفاصيل الأمر / الإجراء" : "Command / Action detail",
                          snippet: item.detail.slice(0, 1200),
                          truncated: Boolean(item.commandTruncated),
                        },
                      }
                    : {}),
                })}
                locale={locale}
                hiddenBlockTypes={["summary_header", "comparison_matrix", "quick_reply_chips", "callout_banner", "secure_handoff_action"]}
                compact
              />
            ) : null}

            {item.category === "computer_use_approval" ? (
              <div className="cc-row-actions">
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={busy}
                  onClick={() => void handleRespondInteraction(item, "thread")}
                >
                  {ar ? "سماح لهذه الجلسة" : "Allow for thread"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  disabled={busy}
                  onClick={() => void handleRespondInteraction(item, "always")}
                >
                  {ar ? "سماح دائماً" : "Always allow"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-danger"
                  disabled={busy}
                  onClick={() => void handleRespondInteraction(item, "deny")}
                >
                  {ar ? "رفض" : "Deny"}
                </button>
              </div>
            ) : item.category === "provider_approval" ? (
              item.commandTruncated ? (
                <div className="cc-row-actions">
                  <span className="cc-meta-chip cc-pill cc-stage-blocked">
                    {ar
                      ? "تم اقتطاع الأمر لطوله — افتح الجلسة لمراجعته كاملاً قبل الموافقة"
                      : "Command truncated — open thread to inspect full command before approving"}
                  </span>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    onClick={() => navigate.toThread(item.threadId, { split: true })}
                  >
                    {ar ? "مراجعة الأمر الكامل" : "Inspect full command"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger"
                    disabled={busy}
                    onClick={() => void handleRespondInteraction(item, "deny")}
                  >
                    {ar ? "رفض" : "Deny"}
                  </button>
                </div>
              ) : (
                <div className="cc-row-actions">
                  {(!item.availableDecisions?.length ||
                    item.availableDecisions.includes("allow_for_session")) ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-primary"
                      disabled={busy}
                      onClick={() => void handleRespondInteraction(item, "allow_for_session")}
                    >
                      {ar ? "سماح للجلسة" : "Allow for session"}
                    </button>
                  ) : null}
                  {(!item.availableDecisions?.length ||
                    item.availableDecisions.includes("allow_once")) ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      disabled={busy}
                      onClick={() => void handleRespondInteraction(item, "allow_once")}
                    >
                      {ar ? "سماح مرة واحدة" : "Allow once"}
                    </button>
                  ) : null}
                  {(!item.availableDecisions?.length ||
                    item.availableDecisions.includes("deny")) ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-danger"
                      disabled={busy}
                      onClick={() => void handleRespondInteraction(item, "deny")}
                    >
                      {ar ? "رفض" : "Deny"}
                    </button>
                  ) : null}
                </div>
              )
            ) : item.category === "user_question" ? (
              <div className="cc-section-block">
                {item.questions.map((q) => {
                  const key = `${item.id}_${q.id}`;
                  const picked = selectedOptions[key] ?? [];
                  return (
                    <div key={q.id} className="cc-section-block">
                      <span className="cc-item-notes" dir="auto">{q.prompt}</span>
                      {q.options.length > 0 ? (
                        <div className="cc-chip-row">
                          {q.options.map((opt) => {
                            const active = picked.includes(opt.id);
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                className={active ? "cc-btn cc-btn-sm cc-btn-primary" : "cc-btn cc-btn-sm"}
                                aria-pressed={active}
                                onClick={() =>
                                  setSelectedOptions((prev) => {
                                    const cur = prev[key] ?? [];
                                    const next = q.multiSelect
                                      ? cur.includes(opt.id)
                                        ? cur.filter((id) => id !== opt.id)
                                        : [...cur, opt.id]
                                      : [opt.id];
                                    return { ...prev, [key]: next };
                                  })
                                }
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      {q.allowFreeText ? (
                        <input
                          type="text"
                          className="cc-input cc-grow"
                          dir={resolveTextDir(questionDrafts[key] ?? "", locale)}
                          placeholder={ar ? "أو اكتب إجابتك هنا..." : "Or type your answer..."}
                          value={questionDrafts[key] ?? ""}
                          onChange={(e) =>
                            setQuestionDrafts((prev) => ({
                              ...prev,
                              [key]: e.target.value,
                            }))
                          }
                        />
                      ) : null}
                    </div>
                  );
                })}
                <div className="cc-row-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    disabled={busy}
                    onClick={() => void handleRespondInteraction(item)}
                  >
                    {ar ? "إرسال الإجابة" : "Send answer"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="cc-row-actions">
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  onClick={() => navigate.toThread(item.threadId, { split: true })}
                >
                  {ar ? "فتح الجلسة وإتمام الإجراء" : "Open thread to finish"}
                </button>
              </div>
            )}
          </article>
        );
      })}

      {takeovers.map((session) => {
        const isActive = session.status === "human_active";
        return (
          <article key={session.id} className="cc-takeover-card">
            <div className="cc-row-between">
              <div className="cc-chip-row">
                <span className="cc-auto-status cc-bell-pending-tag">
                  {ar
                    ? TAKEOVER_KIND_LABELS_AR[session.kind]
                    : TAKEOVER_KIND_LABELS_EN[session.kind]}
                </span>
                <span className="cc-meta-chip">
                  {isActive
                    ? ar
                      ? "التحكم بيدك الآن"
                      : "You have control"
                    : ar
                      ? "بانتظار تولّيك"
                      : "Waiting for takeover"}
                </span>
              </div>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => onInspectTask(session.taskId)}
              >
                {ar ? "فحص المهمة" : "Inspect"}
              </button>
            </div>
            <strong className="cc-item-title" dir="auto">{session.summary}</strong>
            <p className="cc-item-notes" dir={ar ? "rtl" : "ltr"}>
              {ar ? session.instructionsAr : session.instructionsEn}
            </p>
            {session.targetUrl && /^https?:\/\//i.test(session.targetUrl) ? (
              <a
                href={session.targetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="cc-meta-chip cc-ltr-num cc-wrap-url"
              >
                {session.targetUrl}
              </a>
            ) : session.targetUrl ? (
              <span className="cc-meta-chip cc-ltr-num cc-wrap-url">{session.targetUrl}</span>
            ) : null}
            <div className="cc-takeover-note-row">
              <input
                type="text"
                className="cc-input cc-grow"
                dir={resolveTextDir(takeoverNotes[session.id] ?? "", locale)}
                placeholder={
                  ar
                    ? "ملاحظة اختيارية للوكيل بعد الإتمام..."
                    : "Optional note for agent on resume..."
                }
                value={takeoverNotes[session.id] ?? ""}
                onChange={(e) =>
                  setTakeoverNotes((prev) => ({
                    ...prev,
                    [session.id]: e.target.value,
                  }))
                }
              />
              {!isActive ? (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={busyKey === `tko_open_${session.id}`}
                  onClick={() => void handleOpenTakeover(session)}
                >
                  {ar ? "تولّي التحكم الآن" : "Take over now"}
                </button>
              ) : null}
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                disabled={busyKey === `tko_resume_${session.id}`}
                onClick={() => void handleResumeTakeover(session)}
              >
                {ar ? "أنهيت — استئناف الوكيل" : "Done — Resume agent"}
              </button>
            </div>
          </article>
        );
      })}
    </div>
  );
}
