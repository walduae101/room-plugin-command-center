import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  resolveTextDir,
  type DecisionCard,
  type DesignOption,
  type InteractionResponsePayload,
  type ProjectProfile,
} from "../shared/ui-model";
import { GenerativeInteractionRenderer } from "./GenerativeInteractionRenderer";
import { resolveDesignPreview } from "./design-preview";
import {
  applySnapshot,
  clearDecisionsAnsweredOptimistic,
  markDecisionsAnsweredOptimistic,
} from "./store";

type ClarificationCardsProps = {
  cards: readonly DecisionCard[];
  projects: readonly ProjectProfile[];
  locale: "ar" | "en";
  title?: string;
};

/**
 * Minimal-action clarification & design option cards:
 * - Single-select cards apply immediately in 1 click.
 * - "اعتمد كل التوصيات وابدأ فوراً" selects AND submits all recommendations in 1 click.
 * - Manual input stays collapsed behind "إجابة مخصصة..." until needed.
 */
export function ClarificationCards({
  cards,
  projects,
  locale,
  title,
}: ClarificationCardsProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const [selectedById, setSelectedById] = useState<Record<string, string[]>>({});
  const [manualById, setManualById] = useState<Record<string, string>>({});
  const [payloadById, setPayloadById] = useState<Record<string, InteractionResponsePayload>>({});
  const [manualOpenById, setManualOpenById] = useState<Record<string, boolean>>({});
  const [failedPreviewPaths, setFailedPreviewPaths] = useState<Record<string, boolean>>({});
  const [lightbox, setLightbox] = useState<{
    card: DecisionCard;
    opt: DesignOption;
    src: string;
    badge: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  const openCards = cards.filter((c) => c.status === "open");
  if (openCards.length === 0) return null;

  const projectName = (id: string | null) =>
    id ? projects.find((p) => p.projectId === id)?.name ?? id : ar ? "الكل" : "All";

  const submitAnswersPayload = async (
    answers: Array<{
      id: string;
      selectedChoices: string[];
      manualAnswer: string | null;
      responsePayload?: InteractionResponsePayload | null;
    }>,
  ) => {
    if (answers.length === 0) return;
    const ids = answers.map((a) => a.id);
    setSubmitting(true);
    markDecisionsAnsweredOptimistic(ids);
    try {
      const payload = answers.map((a) => ({
        ...a,
        ...(a.responsePayload || payloadById[a.id]
          ? { responsePayload: a.responsePayload ?? payloadById[a.id] }
          : {}),
      }));
      const res = await rpc.call("submitDecisionAnswers", { answers: payload });
      applySnapshot(res.snapshot, { source: "rpc" });
      const submittedSet = new Set(ids);
      setSelectedById((prev) => {
        const next = { ...prev };
        for (const id of submittedSet) delete next[id];
        return next;
      });
      setManualById((prev) => {
        const next = { ...prev };
        for (const id of submittedSet) delete next[id];
        return next;
      });
      setPayloadById((prev) => {
        const next = { ...prev };
        for (const id of submittedSet) delete next[id];
        return next;
      });
      toast.success(
        res.resumedProjects.length > 0
          ? ar
            ? `تم تطبيق ${answers.length} قرار واستئناف العمل`
            : `Applied ${answers.length} choice(s) and resumed`
          : ar
            ? `تم حفظ ${answers.length} إجابة`
            : `Saved ${answers.length} answer(s)`,
      );
    } catch {
      clearDecisionsAnsweredOptimistic(ids);
      void rpc
        .call("getBoardSnapshot", null)
        .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
        .catch(() => undefined);
      toast.error(ar ? "تعذّر إرسال الإجابات" : "Could not submit answers");
    } finally {
      setSubmitting(false);
    }
  };

  const handleChoiceClick = (card: DecisionCard, choice: string) => {
    if (card.selectionMode === "single" && !(manualById[card.id] ?? "").trim()) {
      void submitAnswersPayload([
        { id: card.id, selectedChoices: [choice], manualAnswer: null },
      ]);
      return;
    }
    setSelectedById((prev) => {
      const current = prev[card.id] ?? [];
      if (card.selectionMode === "single") {
        return { ...prev, [card.id]: current.includes(choice) ? [] : [choice] };
      }
      const next = current.includes(choice)
        ? current.filter((c) => c !== choice)
        : [...current, choice];
      return { ...prev, [card.id]: next };
    });
  };

  const acceptAllRecommendedAndStart = () => {
    const recsPayload: Array<{ id: string; selectedChoices: string[]; manualAnswer: string | null }> = [];
    const nextSelected: Record<string, string[]> = { ...selectedById };
    for (const card of openCards) {
      const recs = card.recommendedChoices.filter((r) => card.choices.includes(r));
      if (recs.length === 0) continue;
      const picked = card.selectionMode === "single" ? [recs[0]!] : recs;
      nextSelected[card.id] = picked;
      recsPayload.push({ id: card.id, selectedChoices: picked, manualAnswer: null });
    }
    setSelectedById(nextSelected);
    if (recsPayload.length > 0) {
      void submitAnswersPayload(recsPayload);
    } else {
      toast.info(ar ? "لا توجد توصيات محددة في الأسئلة المفتوحة" : "No recommendations available");
    }
  };

  const hasAnyRecommendations = openCards.some((c) =>
    c.recommendedChoices.some((r) => c.choices.includes(r)),
  );

  const buildPendingAnswers = () =>
    openCards
      .map((card) => ({
        id: card.id,
        selectedChoices: selectedById[card.id] ?? [],
        manualAnswer: (manualById[card.id] ?? "").trim() || null,
      }))
      .filter((a) => a.selectedChoices.length > 0 || Boolean(a.manualAnswer));

  const readyCount = buildPendingAnswers().length;

  return (
    <section
      className="cc-clarify-wrap"
      aria-label={ar ? "أسئلة التوضيح وخيارات التصميم" : "Clarification and design options"}
    >
      <div className="cc-clarify-sticky">
        <div className="cc-clarify-head">
          <div className="cc-clarify-title-block">
            <span className="cc-section-title">
              {title ??
                (ar
                  ? `أسئلة مفتوحة (${openCards.length})`
                  : `Open questions (${openCards.length})`)}
            </span>
          </div>
          <div className="cc-row-actions">
            {hasAnyRecommendations ? (
              <button
                type="button"
                className="cc-btn cc-btn-primary"
                disabled={submitting}
                onClick={acceptAllRecommendedAndStart}
              >
                {ar ? "اعتمد كل التوصيات وابدأ فوراً" : "Accept all & start"}
              </button>
            ) : null}
            {readyCount > 0 ? (
              <button
                type="button"
                className="cc-btn"
                disabled={submitting}
                onClick={() => void submitAnswersPayload(buildPendingAnswers())}
              >
                {ar ? `إرسال (${readyCount})` : `Submit (${readyCount})`}
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="cc-list">
        {openCards.map((card) => {
          const picked = selectedById[card.id] ?? [];
          const manual = manualById[card.id] ?? "";
          const manualOpen = Boolean(manualOpenById[card.id]);
          const isAnswered = picked.length > 0 || manual.trim().length > 0;
          const isDesign = card.designOptions.length > 0 || card.category === "design";
          const isNonBlocking = !card.blocking || isDesign;
          const orderedChoices = [...card.choices].sort((a, b) => {
            const arRec = card.recommendedChoices.includes(a) ? 0 : 1;
            const brRec = card.recommendedChoices.includes(b) ? 0 : 1;
            return arRec - brRec;
          });

          return (
            <div
              key={card.id}
              className={
                isAnswered ? "cc-clarify-card cc-clarify-answered" : "cc-clarify-card"
              }
            >
              <div className="cc-chip-row">
                <span className="cc-pill cc-pill-human">
                  {card.selectionMode === "multi"
                    ? ar
                      ? "اختيار متعدد"
                      : "Multi-select"
                    : ar
                      ? "نقرة واحدة"
                      : "1-click"}
                </span>
                {isNonBlocking ? (
                  <span className="cc-pill cc-pill-info">
                    {ar ? "لا يوقف التطوير" : "Non-blocking"}
                  </span>
                ) : null}
                <span className="cc-meta-chip">{projectName(card.projectId)}</span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-push-end"
                  disabled={submitting}
                  onClick={() =>
                    void rpc
                      .call("deleteDecision", { id: card.id })
                      .then((res) => applySnapshot(res.snapshot))
                      .catch((err) => {
                        toast.error(String(err).slice(0, 120) || (ar ? "تعذّر تجاهل البطاقة" : "Could not dismiss card"));
                      })
                  }
                >
                  {ar ? "تجاهل" : "Dismiss"}
                </button>
              </div>

              <p className="cc-item-title" dir={resolveTextDir(card.prompt, locale)}>{card.prompt}</p>
              {card.recommendation ? (
                <p className="cc-item-notes" dir={resolveTextDir(card.recommendation, locale)}>{card.recommendation}</p>
              ) : null}

              {card.uiSpec &&
              card.uiSpec.blocks.some(
                (b) =>
                  b.type === "checklist_gate" ||
                  b.type === "parameter_controls" ||
                  b.type === "structured_form" ||
                  b.type === "callout_banner" ||
                  b.type === "metric_strip" ||
                  b.type === "visual_compare" ||
                  b.type === "secure_handoff_action",
              ) ? (
                <GenerativeInteractionRenderer
                  spec={card.uiSpec}
                  locale={locale}
                  hiddenBlockTypes={["summary_header", "comparison_matrix", "quick_reply_chips"]}
                  compact
                  disabled={submitting}
                  onChangePayload={(p) =>
                    setPayloadById((prev) => ({ ...prev, [card.id]: p }))
                  }
                />
              ) : null}

              {card.designOptions.length > 0 ? (
                <div className="cc-design-grid" role="radiogroup" aria-label={card.prompt}>
                  {card.designOptions.map((opt) => {
                    const isSelected = picked.includes(opt.title);
                    const isRec = opt.recommended || card.recommendedChoices.includes(opt.title);
                    const isApplied = card.appliedChoice === opt.title;
                    const pathKey = opt.previewPath ?? "";
                    const preview = resolveDesignPreview(
                      opt,
                      ar,
                      Boolean(pathKey && failedPreviewPaths[pathKey]),
                    );
                    return (
                      <div
                        key={opt.id}
                        className={
                          isSelected ? "cc-design-card cc-design-selected" : "cc-design-card"
                        }
                      >
                        <div className="cc-design-preview-wrap">
                          <img
                            src={preview.src}
                            alt={opt.title}
                            className="cc-design-preview-img"
                            onError={() => {
                              if (pathKey && !failedPreviewPaths[pathKey]) {
                                setFailedPreviewPaths((prev) => ({
                                  ...prev,
                                  [pathKey]: true,
                                }));
                              }
                            }}
                          />
                          <span className="cc-preview-badge">{preview.badge}</span>
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-preview-zoom-btn"
                            aria-label={ar ? `تكبير معاينة ${opt.title}` : `Zoom ${opt.title}`}
                            onClick={() =>
                              setLightbox({
                                card,
                                opt,
                                src: preview.src,
                                badge: preview.badge,
                              })
                            }
                          >
                            {ar ? "تكبير" : "Zoom"}
                          </button>
                        </div>

                        <button
                          type="button"
                          role="radio"
                          disabled={submitting}
                          aria-checked={isSelected}
                          className="cc-design-select-btn"
                          onClick={() => handleChoiceClick(card, opt.title)}
                        >
                          <div className="cc-row-between">
                            <strong className="cc-card-title">{opt.title}</strong>
                            <div className="cc-chip-row">
                              {isApplied ? (
                                <span className="cc-pill cc-pill-info">
                                  {ar ? "مفعّل" : "Active"}
                                </span>
                              ) : null}
                              {isRec ? (
                                <span className="cc-rec-badge">
                                  {ar ? "موصى به" : "Recommended"}
                                </span>
                              ) : null}
                            </div>
                          </div>
                          {opt.palette.length > 0 ? (
                            <div className="cc-swatch-row">
                              {opt.palette.map((hex, i) => (
                                <span
                                  key={`${hex}-${i}`}
                                  className="cc-swatch-dot"
                                  style={{ backgroundColor: hex }}
                                  title={hex}
                                />
                              ))}
                            </div>
                          ) : null}
                          <p className="cc-item-notes">{opt.concept}</p>
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div
                  className="cc-clarify-options"
                  role={card.selectionMode === "multi" ? "group" : "radiogroup"}
                  aria-label={card.prompt}
                >
                  {orderedChoices.map((choice) => {
                    const isSelected = picked.includes(choice);
                    const isRec = card.recommendedChoices.includes(choice);
                    return (
                      <button
                        key={choice}
                        type="button"
                        disabled={submitting}
                        role={card.selectionMode === "multi" ? "checkbox" : "radio"}
                        aria-checked={isSelected}
                        className={
                          isSelected ? "cc-option-btn cc-option-selected" : "cc-option-btn"
                        }
                        onClick={() => handleChoiceClick(card, choice)}
                      >
                        <span className="cc-option-mark" aria-hidden="true">
                          {isSelected ? "✓" : card.selectionMode === "multi" ? "□" : "○"}
                        </span>
                        <span className="cc-option-text">{choice}</span>
                        {isRec ? (
                          <span className="cc-rec-badge">
                            {ar ? "موصى به" : "Recommended"}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}

              {card.allowManual ? (
                manualOpen ? (
                  <form
                    className="cc-inline-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const txt = manual.trim();
                      if (!txt) return;
                      void submitAnswersPayload([
                        { id: card.id, selectedChoices: picked, manualAnswer: txt },
                      ]);
                    }}
                  >
                    <input
                      type="text"
                      className="cc-input cc-grow"
                      dir={resolveTextDir(manual, locale)}
                      aria-label={ar ? "إجابة يدوية" : "Manual answer"}
                      placeholder={ar ? "اكتب إجابتك المخصصة..." : "Enter custom answer..."}
                      value={manual}
                      onChange={(e) =>
                        setManualById((prev) => ({ ...prev, [card.id]: e.target.value }))
                      }
                    />
                    <button type="submit" disabled={submitting} className="cc-btn cc-btn-sm cc-btn-primary">
                      {ar ? "إرسال" : "Send"}
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="cc-subtask-toggle-btn"
                    onClick={() =>
                      setManualOpenById((prev) => ({ ...prev, [card.id]: true }))
                    }
                  >
                    {ar ? "إجابة مخصصة..." : "Custom answer..."}
                  </button>
                )
              ) : null}
            </div>
          );
        })}
      </div>

      {(() => {
        if (!lightbox) return null;
        const node = (
          <div
            className="cc-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={lightbox.opt.title}
            dir={ar ? "rtl" : "ltr"}
            onClick={() => setLightbox(null)}
          >
            <div className="cc-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
              <div className="cc-row-between">
                <div className="cc-chip-row">
                  <strong className="cc-card-title">{lightbox.opt.title}</strong>
                  <span className="cc-meta-chip">{lightbox.badge}</span>
                </div>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-lightbox-close"
                  onClick={() => setLightbox(null)}
                >
                  {ar ? "إغلاق" : "Close"}
                </button>
              </div>
              <img
                src={lightbox.src}
                alt={lightbox.opt.title}
                className="cc-lightbox-img"
              />
              <p className="cc-hero-goal-text">{lightbox.opt.concept}</p>
              {lightbox.opt.layout ? (
                <p className="cc-item-notes">
                  {ar ? `التخطيط: ${lightbox.opt.layout}` : `Layout: ${lightbox.opt.layout}`}
                </p>
              ) : null}
              {lightbox.opt.palette.length > 0 ? (
                <div className="cc-swatch-row">
                  {lightbox.opt.palette.map((hex, i) => (
                    <span
                      key={`${hex}-${i}`}
                      className="cc-swatch-dot"
                      style={{ backgroundColor: hex }}
                      title={hex}
                    />
                  ))}
                </div>
              ) : null}
              <div className="cc-row-between">
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => setLightbox(null)}
                >
                  {ar ? "إغلاق" : "Close"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-primary"
                  disabled={submitting}
                  onClick={() => {
                    const { card, opt } = lightbox;
                    setLightbox(null);
                    void submitAnswersPayload([
                      { id: card.id, selectedChoices: [opt.title], manualAnswer: null },
                    ]);
                  }}
                >
                  {ar ? "اعتماد هذا التصميم" : "Select this design"}
                </button>
              </div>
            </div>
          </div>
        );
        return typeof document !== "undefined" ? createPortal(node, document.body) : node;
      })()}
    </section>
  );
}
