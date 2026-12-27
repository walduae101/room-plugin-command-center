import { useMemo, useState } from "react";
import {
  hasAnySecretFieldHint,
  isSafeUiUrl,
  resolveTextDir,
  type InteractionResponsePayload,
  type InteractionUiBlock,
  type InteractionUiSpec,
} from "../shared/ui-model";

type GenerativeInteractionRendererProps = {
  spec: InteractionUiSpec;
  locale: "ar" | "en";
  /** Optionally skip block types already rendered by host card chrome (e.g., comparison_matrix when NeedsYouCard shows Top-3). */
  hiddenBlockTypes?: readonly InteractionUiBlock["type"][];
  compact?: boolean;
  disabled?: boolean;
  onChangePayload?: (payload: InteractionResponsePayload) => void;
  onSelectOption?: (optionId: string, label: string) => void;
  onQuickReply?: (value: string, label: string) => void;
  onLaunchTakeover?: (targetUrl?: string) => void;
};

const RISK_LABELS_AR: Record<string, string> = {
  low: "منخفضة",
  medium: "متوسطة",
  high: "مرتفعة",
  critical: "حرجة",
};

const RISK_LABELS_EN: Record<string, string> = {
  low: "Low risk",
  medium: "Medium risk",
  high: "High risk",
  critical: "Critical risk",
};

const OUTCOME_LABELS_AR: Record<string, string> = {
  tried: "جُرّب",
  failed: "تعذّر",
  passed: "نجح",
  escalated: "صُعّد",
};

const OUTCOME_LABELS_EN: Record<string, string> = {
  tried: "Tried",
  failed: "Failed",
  passed: "Passed",
  escalated: "Escalated",
};

function toSafeMediaSrc(item: { imagePath?: string; previewUrl?: string }): string | null {
  if (item.previewUrl && isSafeUiUrl(item.previewUrl)) {
    return item.previewUrl;
  }
  if (item.imagePath && item.imagePath.trim()) {
    return `/api/v1/plugins/command-center/preview-image?path=${encodeURIComponent(item.imagePath.trim())}`;
  }
  return null;
}

/**
 * Safe Declarative Generative UI Renderer (zero-zod, zero dangerouslySetInnerHTML).
 * - Renders 12 composable domain-adaptive blocks using native Command Center theme tokens.
 * - Double-checks SECRET_FIELD_PATTERN client-side so credentials never enter board forms.
 * - Trusted Chrome invariant: NEVER renders irreversible Approve/Reject/Apply/Undo submit buttons.
 */
export function GenerativeInteractionRenderer({
  spec,
  locale,
  hiddenBlockTypes,
  compact = false,
  disabled = false,
  onChangePayload,
  onSelectOption,
  onQuickReply,
  onLaunchTakeover,
}: GenerativeInteractionRendererProps) {
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";

  const initialChecklist = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const b of spec.blocks) {
      if (b.type === "checklist_gate") {
        for (const it of b.items) {
          out[it.id] = Boolean(it.checkedByDefault);
        }
      }
    }
    return out;
  }, [spec.blocks]);

  const initialParams = useMemo(() => {
    const out: Record<string, number | boolean | string> = {};
    for (const b of spec.blocks) {
      if (b.type === "parameter_controls") {
        for (const c of b.controls) {
          out[c.id] = c.defaultValue;
        }
      }
    }
    return out;
  }, [spec.blocks]);

  const initialForm = useMemo(() => {
    const out: Record<string, string | string[]> = {};
    for (const b of spec.blocks) {
      if (b.type === "structured_form") {
        for (const f of b.fields) {
          if (f.defaultValue !== undefined) out[f.id] = f.defaultValue;
        }
      }
    }
    return out;
  }, [spec.blocks]);

  const [selectedOptionId, setSelectedOptionId] = useState<string | undefined>(undefined);
  const [checklist, setChecklist] = useState<Record<string, boolean>>(initialChecklist);
  const [parameters, setParameters] = useState<Record<string, number | boolean | string>>(initialParams);
  const [formValues, setFormValues] = useState<Record<string, string | string[]>>(initialForm);
  const [compareIdx, setCompareIdx] = useState<number>(0);

  const emit = (patch: Partial<InteractionResponsePayload>) => {
    if (!onChangePayload) return;
    onChangePayload({
      selectedOptionId,
      checklist,
      parameters,
      formValues,
      ...patch,
    });
  };

  const hiddenSet = new Set(hiddenBlockTypes ?? []);
  const visibleBlocks = spec.blocks.filter((b) => !hiddenSet.has(b.type));
  if (visibleBlocks.length === 0) return null;

  return (
    <div
      className={compact ? "cc-genui-root cc-genui-compact" : "cc-genui-root"}
      dir={dir}
      data-archetype={spec.archetype}
      data-generated-by={spec.generatedBy}
    >
      {visibleBlocks.map((block, bIdx) => {
        if (block.type === "summary_header") {
          const sevCls =
            block.severity === "critical"
              ? "cc-genui-sev-critical"
              : block.severity === "warn"
                ? "cc-genui-sev-warn"
                : "cc-genui-sev-info";
          return (
            <div key={`b_${bIdx}`} className={`cc-genui-header ${sevCls}`}>
              <div className="cc-chip-row">
                {block.badge ? <span className="cc-meta-chip">{block.badge}</span> : null}
              </div>
              <h4 className="cc-genui-title" dir={resolveTextDir(block.title, locale)}>
                {block.title}
              </h4>
              {block.subtitle ? (
                <p className="cc-genui-subtitle" dir={resolveTextDir(block.subtitle, locale)}>
                  {block.subtitle}
                </p>
              ) : null}
            </div>
          );
        }

        if (block.type === "callout_banner") {
          return (
            <div
              key={`b_${bIdx}`}
              className={`cc-genui-callout cc-genui-tone-${block.tone}`}
              role="note"
            >
              <strong className="cc-genui-callout-title" dir={resolveTextDir(block.title, locale)}>
                {block.title}
              </strong>
              <p className="cc-genui-callout-body" dir={resolveTextDir(block.body, locale)}>
                {block.body}
              </p>
            </div>
          );
        }

        if (block.type === "metric_strip") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-metrics">
              {block.items.map((m, mIdx) => (
                <div
                  key={mIdx}
                  className={`cc-genui-metric cc-genui-metric-${m.tone ?? "neutral"}`}
                >
                  <span className="cc-genui-metric-label">{m.label}</span>
                  <strong className="cc-genui-metric-value cc-ltr-num">{m.value}</strong>
                  {m.hint ? <span className="cc-genui-metric-hint">{m.hint}</span> : null}
                </div>
              ))}
            </div>
          );
        }

        if (block.type === "comparison_matrix") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-compare-grid" role="radiogroup">
              {block.options.map((opt) => {
                const isSelected = selectedOptionId === opt.id;
                const riskText = opt.risk
                  ? ar
                    ? RISK_LABELS_AR[opt.risk] ?? opt.risk
                    : RISK_LABELS_EN[opt.risk] ?? opt.risk
                  : null;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    disabled={disabled}
                    className={`cc-genui-option-card${opt.recommended ? " cc-genui-option-rec" : ""}${isSelected ? " cc-genui-option-selected" : ""}`}
                    onClick={() => {
                      setSelectedOptionId(opt.id);
                      emit({ selectedOptionId: opt.id });
                      onSelectOption?.(opt.id, opt.title);
                    }}
                  >
                    <div className="cc-row-between">
                      <span className="cc-chip-row">
                        {opt.rank ? (
                          <span className="cc-meta-chip cc-ltr-num">#{opt.rank}</span>
                        ) : null}
                        {opt.recommended ? (
                          <span className="cc-rec-badge">
                            {ar ? "التوصية الأفضل" : "Recommended"}
                          </span>
                        ) : null}
                      </span>
                      {riskText ? <span className="cc-meta-chip">{riskText}</span> : null}
                    </div>
                    <strong className="cc-genui-option-title" dir={resolveTextDir(opt.title, locale)}>
                      {opt.title}
                    </strong>
                    {opt.summary ? (
                      <p className="cc-genui-option-summary" dir={resolveTextDir(opt.summary, locale)}>
                        {opt.summary}
                      </p>
                    ) : null}
                    {opt.pros && opt.pros.length > 0 ? (
                      <div className="cc-genui-option-meta cc-genui-pro">
                        {opt.pros.slice(0, 2).join(" · ")}
                      </div>
                    ) : null}
                    {opt.cons && opt.cons.length > 0 ? (
                      <div className="cc-genui-option-meta cc-genui-con">
                        {opt.cons.slice(0, 2).join(" · ")}
                      </div>
                    ) : null}
                    {opt.effort ? (
                      <span className="cc-item-notes">{opt.effort}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          );
        }

        if (block.type === "visual_compare") {
          const safeItems = block.items
            .map((it) => ({ ...it, src: toSafeMediaSrc(it) }))
            .filter((it): it is typeof it & { src: string } => Boolean(it.src));
          if (safeItems.length === 0) return null;
          if (block.mode === "before_after" && safeItems.length === 2) {
            const activeItem = safeItems[compareIdx === 1 ? 1 : 0]!;
            return (
              <div key={`b_${bIdx}`} className="cc-genui-visual-wrap">
                <div className="cc-genui-seg-row" role="tablist">
                  {safeItems.map((it, idx) => (
                    <button
                      key={it.id}
                      type="button"
                      role="tab"
                      aria-selected={compareIdx === idx}
                      className={`cc-btn cc-genui-touch-btn${compareIdx === idx ? " cc-btn-primary" : ""}`}
                      onClick={() => setCompareIdx(idx)}
                    >
                      {it.label}
                    </button>
                  ))}
                </div>
                <figure className="cc-genui-visual-figure">
                  <img src={activeItem.src} alt={activeItem.label} className="cc-genui-visual-img" />
                  {activeItem.caption ? (
                    <figcaption className="cc-item-notes">{activeItem.caption}</figcaption>
                  ) : null}
                </figure>
              </div>
            );
          }
          return (
            <div key={`b_${bIdx}`} className="cc-genui-visual-grid">
              {safeItems.map((it) => (
                <figure key={it.id} className="cc-genui-visual-figure">
                  <img src={it.src} alt={it.label} className="cc-genui-visual-img" />
                  <figcaption className="cc-genui-visual-cap">
                    <span>{it.label}</span>
                    {it.recommended ? (
                      <span className="cc-rec-badge">{ar ? "موصى به" : "Best"}</span>
                    ) : null}
                  </figcaption>
                </figure>
              ))}
            </div>
          );
        }

        if (block.type === "checklist_gate") {
          const doneCount = block.items.filter((it) => Boolean(checklist[it.id])).length;
          return (
            <div key={`b_${bIdx}`} className="cc-genui-checklist" role="group" aria-label={block.title}>
              <div className="cc-genui-block-head">
                <strong className="cc-genui-block-title">{block.title}</strong>
                <span className="cc-meta-chip cc-ltr-num">
                  {doneCount}/{block.items.length}
                </span>
              </div>
              <div className="cc-genui-checklist-items">
                {block.items.map((it) => {
                  const checked = Boolean(checklist[it.id]);
                  return (
                    <label
                      key={it.id}
                      className={`cc-genui-check-row${checked ? " cc-genui-check-done" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) => {
                          const next = { ...checklist, [it.id]: e.target.checked };
                          setChecklist(next);
                          emit({ checklist: next });
                        }}
                      />
                      <span className="cc-genui-check-copy">
                        <strong dir={resolveTextDir(it.label, locale)}>{it.label}</strong>
                        {it.detail ? (
                          <span className="cc-item-notes" dir={resolveTextDir(it.detail, locale)}>
                            {it.detail}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          );
        }

        if (block.type === "parameter_controls") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-params">
              {block.title ? <strong className="cc-genui-block-title">{block.title}</strong> : null}
              <div className="cc-genui-params-list">
                {block.controls.map((ctrl) => {
                  const val = parameters[ctrl.id] ?? ctrl.defaultValue;
                  if (ctrl.kind === "toggle") {
                    const checked = Boolean(val);
                    return (
                      <div key={ctrl.id} className="cc-genui-param-row">
                        <span>{ctrl.label}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={checked}
                          disabled={disabled}
                          className={`cc-btn cc-genui-touch-btn${checked ? " cc-btn-primary" : ""}`}
                          onClick={() => {
                            const next = { ...parameters, [ctrl.id]: !checked };
                            setParameters(next);
                            emit({ parameters: next });
                          }}
                        >
                          {checked ? (ar ? "مفعّل" : "On") : ar ? "معطّل" : "Off"}
                        </button>
                      </div>
                    );
                  }
                  if (ctrl.kind === "segmented" && ctrl.options?.length) {
                    return (
                      <div key={ctrl.id} className="cc-genui-param-stack">
                        <span className="cc-label">{ctrl.label}</span>
                        <div className="cc-genui-seg-row" role="radiogroup">
                          {ctrl.options.map((opt) => {
                            const active = String(val) === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={disabled}
                                className={`cc-btn cc-genui-touch-btn${active ? " cc-btn-primary" : ""}`}
                                onClick={() => {
                                  const next = { ...parameters, [ctrl.id]: opt.value };
                                  setParameters(next);
                                  emit({ parameters: next });
                                }}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }
                  const numVal = typeof val === "number" ? val : Number(val) || 0;
                  return (
                    <label key={ctrl.id} className="cc-genui-param-stack">
                      <span className="cc-row-between">
                        <span className="cc-label">{ctrl.label}</span>
                        <strong className="cc-ltr-num">
                          {numVal}
                          {ctrl.unit ?? ""}
                        </strong>
                      </span>
                      <input
                        type={ctrl.kind === "slider" ? "range" : "number"}
                        className={ctrl.kind === "slider" ? "cc-genui-slider" : "cc-input cc-ltr-num"}
                        min={ctrl.min ?? 0}
                        max={ctrl.max ?? 100}
                        step={ctrl.step ?? 1}
                        disabled={disabled}
                        value={numVal}
                        onChange={(e) => {
                          const parsed = Number(e.target.value);
                          if (!Number.isFinite(parsed)) return;
                          const next = { ...parameters, [ctrl.id]: parsed };
                          setParameters(next);
                          emit({ parameters: next });
                        }}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          );
        }

        if (block.type === "structured_form") {
          const safeFields = block.fields.filter((f) => !hasAnySecretFieldHint(f.label, f.id));
          if (safeFields.length === 0) return null;
          return (
            <div key={`b_${bIdx}`} className="cc-genui-form">
              {block.title ? <strong className="cc-genui-block-title">{block.title}</strong> : null}
              <div className="cc-genui-form-fields">
                {safeFields.map((f) => {
                  const raw = formValues[f.id] ?? "";
                  const strVal = Array.isArray(raw) ? raw.join(", ") : String(raw);
                  if (f.kind === "textarea") {
                    return (
                      <label key={f.id} className="cc-genui-field">
                        <span className="cc-label">{f.label}</span>
                        <textarea
                          className="cc-input cc-genui-textarea"
                          dir={resolveTextDir(strVal || f.label, locale)}
                          placeholder={f.placeholder}
                          disabled={disabled}
                          value={strVal}
                          rows={3}
                          onChange={(e) => {
                            const next = { ...formValues, [f.id]: e.target.value };
                            setFormValues(next);
                            emit({ formValues: next });
                          }}
                        />
                      </label>
                    );
                  }
                  if (f.kind === "select" && f.options?.length) {
                    return (
                      <label key={f.id} className="cc-genui-field">
                        <span className="cc-label">{f.label}</span>
                        <select
                          className="cc-input cc-genui-touch-btn"
                          disabled={disabled}
                          value={strVal}
                          onChange={(e) => {
                            const next = { ...formValues, [f.id]: e.target.value };
                            setFormValues(next);
                            emit({ formValues: next });
                          }}
                        >
                          <option value="">{ar ? "اختر..." : "Choose..."}</option>
                          {f.options.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  }
                  if (f.kind === "multiselect" && f.options?.length) {
                    const arrVal = Array.isArray(raw) ? raw : [];
                    return (
                      <div key={f.id} className="cc-genui-field">
                        <span className="cc-label">{f.label}</span>
                        <div className="cc-chip-row">
                          {f.options.map((opt) => {
                            const active = arrVal.includes(opt);
                            return (
                              <button
                                key={opt}
                                type="button"
                                aria-pressed={active}
                                disabled={disabled}
                                className={`cc-btn cc-genui-touch-btn${active ? " cc-btn-primary" : ""}`}
                                onClick={() => {
                                  const nextArr = active
                                    ? arrVal.filter((v) => v !== opt)
                                    : [...arrVal, opt];
                                  const next = { ...formValues, [f.id]: nextArr };
                                  setFormValues(next);
                                  emit({ formValues: next });
                                }}
                              >
                                {opt}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <label key={f.id} className="cc-genui-field">
                      <span className="cc-label">{f.label}</span>
                      <input
                        type={f.kind === "date" ? "date" : "text"}
                        className="cc-input cc-genui-touch-btn"
                        dir={f.kind === "date" ? "ltr" : resolveTextDir(strVal || f.label, locale)}
                        placeholder={f.placeholder}
                        disabled={disabled}
                        value={strVal}
                        onChange={(e) => {
                          const next = { ...formValues, [f.id]: e.target.value };
                          setFormValues(next);
                          emit({ formValues: next });
                        }}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          );
        }

        if (block.type === "secure_handoff_action") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-handoff">
              <strong className="cc-genui-block-title">{block.title}</strong>
              <ol className="cc-genui-handoff-steps">
                {block.instructions.map((step, sIdx) => (
                  <li key={sIdx} dir={resolveTextDir(step, locale)}>
                    {step}
                  </li>
                ))}
              </ol>
              <div className="cc-row-actions">
                {block.targetUrl && isSafeUiUrl(block.targetUrl) ? (
                  <a
                    href={block.targetUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="cc-btn cc-genui-touch-btn cc-wrap-url"
                  >
                    {ar ? "فتح الرابط الرسمي" : "Open official page"}
                  </a>
                ) : null}
                {onLaunchTakeover ? (
                  <button
                    type="button"
                    disabled={disabled}
                    className="cc-btn cc-btn-primary cc-genui-touch-btn"
                    onClick={() => onLaunchTakeover(block.targetUrl)}
                  >
                    {ar ? "فتح جلسة التحكم الآمن" : "Open Live Takeover"}
                  </button>
                ) : null}
              </div>
            </div>
          );
        }

        if (block.type === "diff_or_code_preview") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-code-wrap">
              <div className="cc-row-between">
                <strong className="cc-genui-block-title">{block.title}</strong>
                {block.filePath ? (
                  <span className="cc-meta-chip cc-ltr-num cc-wrap-url">{block.filePath}</span>
                ) : null}
              </div>
              <pre className="cc-genui-code-pre" dir="ltr">
                {block.snippet}
              </pre>
            </div>
          );
        }

        if (block.type === "step_timeline") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-timeline">
              {block.title ? <strong className="cc-genui-block-title">{block.title}</strong> : null}
              <ol className="cc-genui-timeline-list">
                {block.steps.map((st, sIdx) => (
                  <li key={sIdx} className={`cc-genui-timeline-item cc-genui-outcome-${st.outcome}`}>
                    <span className="cc-genui-timeline-dot" aria-hidden="true" />
                    <div className="cc-genui-timeline-copy">
                      <div className="cc-chip-row">
                        <strong className="cc-cell-strong">{st.actor}</strong>
                        <span className="cc-meta-chip">
                          {ar ? OUTCOME_LABELS_AR[st.outcome] ?? st.outcome : OUTCOME_LABELS_EN[st.outcome] ?? st.outcome}
                        </span>
                      </div>
                      <span className="cc-item-notes" dir={resolveTextDir(st.summary, locale)}>
                        {st.summary}
                      </span>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          );
        }

        if (block.type === "quick_reply_chips") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-quick-wrap">
              {block.prompt ? <span className="cc-label">{block.prompt}</span> : null}
              <div className="cc-chip-row">
                {block.chips.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    disabled={disabled}
                    className={`cc-btn cc-genui-touch-btn${chip.tone === "primary" ? " cc-btn-primary" : ""}`}
                    onClick={() => {
                      emit({ quickReply: chip.value });
                      onQuickReply?.(chip.value, chip.label);
                    }}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
          );
        }

        return null;
      })}
    </div>
  );
}
