import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { UrlLink } from "@cloudroom-dev/plugin-sdk/app";
import { FIELD_LIMITS } from "../shared/field-limits";
import { webAddress } from "../shared/web-address";
import { CardPicture } from "./CardMedia";
import { buildPreviewImageUrl } from "./design-preview";
import { LimitNote } from "./LimitNote";
import { OwnDir } from "./ui";
import {
  hasAnySecretFieldHint,
  resolveTextDir,
  typedTextDir,
  type InteractionResponsePayload,
  type InteractionUiSpec,
} from "../shared/ui-model";
import { arabic } from "../shared/arabic";

type GenerativeInteractionRendererProps = {
  /** Its options and quick replies are the buttons of the card, so they are not drawn here. */
  spec: InteractionUiSpec;
  locale: "ar" | "en";
  disabled?: boolean;
  /** Checklist, parameters and form values the owner changed. Untouched sections stay absent. */
  payload?: InteractionResponsePayload;
  onChangePayload?: (payload: InteractionResponsePayload) => void;
  /** Set where the card belongs to a task whose session the owner can take over. */
  onLaunchTakeover?: () => void;
};

const OUTCOME_LABELS_AR: Record<string, string> = {
  tried: arabic`جُرّب`,
  failed: arabic`تعذّر`,
  passed: arabic`نجح`,
  escalated: arabic`صُعّد`,
};

const OUTCOME_LABELS_EN: Record<string, string> = {
  tried: "Tried",
  failed: "Failed",
  passed: "Passed",
  escalated: "Escalated",
};

function pictureSource(item: {
  imagePath?: string;
  previewUrl?: string;
}): { src: string; outsideHost?: string } | null {
  const file = item.imagePath?.trim();
  if (file) return { src: buildPreviewImageUrl(file) };
  const outside = webAddress(item.previewUrl);
  return outside ? { src: outside.href, outsideHost: outside.host } : null;
}

/**
 * Arrow keys inside one radio group or one row of tabs: the focus moves and takes the selection with it.
 * Tabs stand side by side, so up and down still scroll the page there.
 */
export function moveInRadioGroup(e: KeyboardEvent<HTMLElement>, ar: boolean): void {
  const tabs = e.currentTarget.getAttribute("role") === "tablist";
  const forward = e.key === (ar ? "ArrowLeft" : "ArrowRight") || (!tabs && e.key === "ArrowDown");
  const back = e.key === (ar ? "ArrowRight" : "ArrowLeft") || (!tabs && e.key === "ArrowUp");
  if (!forward && !back) return;
  const radios = [
    ...e.currentTarget.querySelectorAll<HTMLButtonElement>(`[role="${tabs ? "tab" : "radio"}"]:not(:disabled)`),
  ];
  const at = radios.indexOf(e.target as HTMLButtonElement);
  if (at < 0) return;
  e.preventDefault();
  const next = radios[(at + (forward ? 1 : radios.length - 1)) % radios.length]!;
  next.focus();
  next.click();
}

type Picture = { id: string; label: string; caption?: string; picture: { src: string; outsideHost?: string } };

/** Two pictures in one place: he looks at one and then at the other. */
function PicturePair({ items, locale }: { items: readonly Picture[]; locale: "ar" | "en" }) {
  const ar = locale === "ar";
  const id = useId();
  const [shown, setShown] = useState(0);
  return (
    <div className="cc-genui-visual-wrap">
      <div
        className="cc-genui-seg-row"
        role="tablist"
        aria-label={ar ? arabic`صورتان للمقارنة` : "Two pictures to compare"}
        onKeyDown={(e) => moveInRadioGroup(e, ar)}
      >
        {items.map((it, idx) => (
          <button
            key={it.id}
            id={`${id}-tab-${idx}`}
            type="button"
            role="tab"
            aria-selected={shown === idx}
            aria-controls={`${id}-picture-${idx}`}
            tabIndex={shown === idx ? 0 : -1}
            className={`cc-btn cc-genui-touch-btn${shown === idx ? " cc-btn-primary" : ""}`}
            onClick={() => setShown(idx)}
          >
            {it.label}
          </button>
        ))}
      </div>
      {items.map((it, idx) => (
        <div
          key={it.id}
          id={`${id}-picture-${idx}`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-${idx}`}
          hidden={shown !== idx}
        >
          <figure className="cc-genui-visual-figure">
            <CardPicture
              key={it.picture.src}
              {...it.picture}
              label={it.label}
              className="cc-genui-visual-img"
              locale={locale}
            />
            {it.caption ? (
              <figcaption className="cc-item-notes">{it.caption}</figcaption>
            ) : null}
          </figure>
        </div>
      ))}
    </div>
  );
}

/** An agent can write in another language than the board has. */
const BlockTitle = ({ text, locale }: { text: string; locale: "ar" | "en" }) => (
  <strong className="cc-genui-block-title" dir={resolveTextDir(text, locale)}>
    {text}
  </strong>
);

/**
 * Safe Declarative Generative UI Renderer (zero-zod, zero dangerouslySetInnerHTML).
 * - Double-checks SECRET_FIELD_PATTERN client-side so credentials never enter board forms.
 * - Trusted Chrome invariant: NEVER renders irreversible Approve/Reject/Apply/Undo submit buttons.
 * - Draws a control only when the surface receives its value, so nothing on screen is a dead end.
 *   A checklist is a list of steps there: a box that nobody reads looks as if it were asked of him.
 */
export function GenerativeInteractionRenderer({
  spec,
  locale,
  disabled = false,
  payload = {},
  onChangePayload,
  onLaunchTakeover,
}: GenerativeInteractionRendererProps) {
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";

  const initialChecklist = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const b of spec.blocks) {
      if (b.type === "checklist_gate") {
        for (const it of b.items) {
          out[it.id] = false;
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

  const baseId = useId();
  const checklist = { ...initialChecklist, ...payload.checklist };
  const parameters = { ...initialParams, ...payload.parameters };
  const formValues = { ...initialForm, ...payload.formValues };

  const emit = (patch: InteractionResponsePayload) => onChangePayload?.({ ...payload, ...patch });

  if (spec.blocks.length === 0) return null;

  return (
    <div
      className="cc-genui-root"
      dir={dir}
      data-archetype={spec.archetype}
      data-generated-by={spec.generatedBy}
    >
      {spec.blocks.map((block, bIdx) => {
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
                  <span className="cc-genui-metric-label" dir={resolveTextDir(m.label, locale)}>{m.label}</span>
                  <strong className="cc-genui-metric-value">
                    <bdi>{m.value}</bdi>
                  </strong>
                  {m.hint ? <span className="cc-genui-metric-hint" dir={resolveTextDir(m.hint, locale)}>{m.hint}</span> : null}
                </div>
              ))}
            </div>
          );
        }

        if (block.type === "visual_compare") {
          const safeItems = block.items.flatMap((it) => {
            const picture = pictureSource(it);
            return picture ? [{ ...it, picture }] : [];
          });
          if (safeItems.length === 0) return null;
          if (block.mode === "before_after" && safeItems.length === 2) {
            return <PicturePair key={`b_${bIdx}`} items={safeItems} locale={locale} />;
          }
          return (
            <div key={`b_${bIdx}`} className="cc-genui-visual-grid">
              {safeItems.map((it) => (
                <figure key={it.id} className="cc-genui-visual-figure">
                  <CardPicture
                    key={it.picture.src}
                    {...it.picture}
                    label={it.label}
                    className="cc-genui-visual-img"
                    locale={locale}
                  />
                  <figcaption className="cc-genui-visual-cap">
                    <span>{it.label}</span>
                    {it.recommended ? (
                      <span className="cc-rec-badge">{ar ? arabic`اقتراحنا` : "Our suggestion"}</span>
                    ) : null}
                  </figcaption>
                </figure>
              ))}
            </div>
          );
        }

        if (block.type === "checklist_gate" && !onChangePayload) {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-checklist">
              <BlockTitle text={block.title} locale={locale} />
              <ol className="cc-genui-handoff-steps" dir={resolveTextDir(block.items[0]?.label ?? "", locale)}>
                {block.items.map((it) => (
                  <li key={it.id}>
                    <OwnDir>{it.label}</OwnDir>
                    {it.detail ? (
                      <p className="cc-item-notes" dir={resolveTextDir(it.detail, locale)}>
                        {it.detail}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            </div>
          );
        }

        if (block.type === "checklist_gate") {
          const doneCount = block.items.filter((it) => Boolean(checklist[it.id])).length;
          return (
            <div key={`b_${bIdx}`} className="cc-genui-checklist" role="group" aria-label={block.title} dir={resolveTextDir(block.title, locale)}>
              <div className="cc-genui-block-head">
                <BlockTitle text={block.title} locale={locale} />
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
                      dir={resolveTextDir(it.label, locale)}
                      className={`cc-genui-check-row${checked ? " cc-genui-check-done" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) => {
                          emit({ checklist: { ...checklist, [it.id]: e.target.checked } });
                        }}
                      />
                      <span className="cc-genui-check-copy">
                        <strong>{it.label}</strong>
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
          if (!onChangePayload) return null;
          return (
            <div key={`b_${bIdx}`} className="cc-genui-params">
              {block.title ? <BlockTitle text={block.title} locale={locale} /> : null}
              <div className="cc-genui-params-list">
                {block.controls.map((ctrl) => {
                  const val = parameters[ctrl.id] ?? ctrl.defaultValue;
                  if (ctrl.kind === "toggle") {
                    const checked = Boolean(val);
                    const state = checked ? (ar ? arabic`مفعّل` : "On") : ar ? arabic`معطّل` : "Off";
                    return (
                      <div key={ctrl.id} className="cc-genui-param-row">
                        <span>{ctrl.label}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={checked}
                          aria-label={`${ctrl.label}: ${state}`}
                          disabled={disabled}
                          className={`cc-btn cc-genui-touch-btn${checked ? " cc-btn-primary" : ""}`}
                          onClick={() => {
                            emit({ parameters: { ...parameters, [ctrl.id]: !checked } });
                          }}
                        >
                          {state}
                        </button>
                      </div>
                    );
                  }
                  if (ctrl.kind === "segmented" && ctrl.options?.length) {
                    return (
                      <div key={ctrl.id} className="cc-genui-param-stack">
                        <span className="cc-label"><bdi>{ctrl.label}</bdi></span>
                        <div
                          className="cc-genui-seg-row"
                          role="radiogroup"
                          aria-label={ctrl.label}
                          onKeyDown={(e) => moveInRadioGroup(e, ar)}
                        >
                          {ctrl.options.map((opt, optIdx, all) => {
                            const active = String(val) === opt.value;
                            const isStop = all.some((o) => String(val) === o.value) ? active : optIdx === 0;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                tabIndex={isStop ? 0 : -1}
                                disabled={disabled}
                                className={`cc-btn cc-genui-touch-btn${active ? " cc-btn-primary" : ""}`}
                                onClick={() => emit({ parameters: { ...parameters, [ctrl.id]: opt.value } })}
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
                        <span className="cc-label"><bdi>{ctrl.label}</bdi></span>
                        <strong>
                          <bdi>
                            {numVal}
                            {/* "20 دولار", but "20%". */}
                            {(ctrl.unit ?? "").trim().replace(/^(?=\p{L})/u, " ")}
                          </bdi>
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
                          emit({ parameters: { ...parameters, [ctrl.id]: parsed } });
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
          if (safeFields.length === 0 || !onChangePayload) return null;
          return (
            <div key={`b_${bIdx}`} className="cc-genui-form">
              {block.title ? <BlockTitle text={block.title} locale={locale} /> : null}
              <div className="cc-genui-form-fields">
                {safeFields.map((f) => {
                  const raw = formValues[f.id] ?? "";
                  const strVal = Array.isArray(raw) ? raw.join(", ") : String(raw);
                  if (f.kind === "textarea") {
                    return (
                      <label key={f.id} className="cc-genui-field">
                        <span className="cc-label"><bdi>{f.label}</bdi></span>
                        <textarea
                          className="cc-input cc-genui-textarea"
                          dir={typedTextDir(strVal || f.label, locale)}
                          placeholder={f.placeholder}
                          disabled={disabled}
                          value={strVal}
                          rows={3}
                          maxLength={FIELD_LIMITS.cardField}
                          onChange={(e) => emit({ formValues: { ...formValues, [f.id]: e.target.value } })}
                        />
                        <LimitNote value={strVal} max={FIELD_LIMITS.cardField} ar={ar} />
                      </label>
                    );
                  }
                  if (f.kind === "select" && f.options?.length) {
                    return (
                      <label key={f.id} className="cc-genui-field">
                        <span className="cc-label"><bdi>{f.label}</bdi></span>
                        <select
                          className="cc-input cc-genui-touch-btn"
                          disabled={disabled}
                          value={strVal}
                          onChange={(e) => emit({ formValues: { ...formValues, [f.id]: e.target.value } })}
                        >
                          <option value="">{ar ? arabic`اختر...` : "Choose..."}</option>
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
                        <span className="cc-label"><bdi>{f.label}</bdi></span>
                        <div className="cc-chip-row" role="group" aria-label={f.label}>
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
                                  emit({ formValues: { ...formValues, [f.id]: nextArr } });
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
                      <span className="cc-label"><bdi>{f.label}</bdi></span>
                      <input
                        type={f.kind === "date" ? "date" : "text"}
                        className="cc-input cc-genui-touch-btn"
                        dir={f.kind === "date" ? "ltr" : typedTextDir(strVal || f.label, locale)}
                        placeholder={f.placeholder}
                        disabled={disabled}
                        value={strVal}
                        maxLength={FIELD_LIMITS.cardField}
                        onChange={(e) => emit({ formValues: { ...formValues, [f.id]: e.target.value } })}
                      />
                      <LimitNote value={strVal} max={FIELD_LIMITS.cardField} ar={ar} />
                    </label>
                  );
                })}
              </div>
            </div>
          );
        }

        if (block.type === "secure_handoff_action") {
          const page = webAddress(block.targetUrl);
          const hostId = `${baseId}-host-${bIdx}`;
          return (
            <div key={`b_${bIdx}`} className="cc-genui-handoff">
              <BlockTitle text={block.title} locale={locale} />
              <ol className="cc-genui-handoff-steps" dir={resolveTextDir(block.instructions[0] ?? "", locale)}>
                {block.instructions.map((step, sIdx) => (
                  <li key={sIdx}>
                    <OwnDir>{step}</OwnDir>
                  </li>
                ))}
              </ol>
              <div className="cc-row-actions">
                {page ? (
                  <>
                    <UrlLink
                      href={page.href}
                      className="cc-btn cc-genui-touch-btn"
                      aria-describedby={hostId}
                    >
                      {ar ? arabic`فتح الصفحة` : "Open page"}
                    </UrlLink>
                    <bdi id={hostId} dir="ltr" className="cc-item-notes cc-wrap-url">
                      {page.host}
                    </bdi>
                  </>
                ) : null}
                {onLaunchTakeover ? (
                  <button
                    type="button"
                    disabled={disabled}
                    // A card has one prominent button, and that is its answer.
                    className="cc-btn cc-genui-touch-btn"
                    onClick={onLaunchTakeover}
                  >
                    {ar ? arabic`سأقوم بهذه الخطوة بنفسي` : "I'll do this step myself"}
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
                <BlockTitle text={block.title} locale={locale} />
                {block.filePath ? (
                  <span className="cc-meta-chip cc-ltr-num cc-wrap-url">{block.filePath}</span>
                ) : null}
              </div>
              {/* The keys scroll it, as a finger does. */}
              <pre className="cc-genui-code-pre" dir="ltr" role="group" aria-label={block.title} tabIndex={0}>
                {block.snippet}
              </pre>
            </div>
          );
        }

        if (block.type === "step_timeline") {
          return (
            <div key={`b_${bIdx}`} className="cc-genui-timeline">
              {block.title ? <BlockTitle text={block.title} locale={locale} /> : null}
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

        return null;
      })}
    </div>
  );
}
