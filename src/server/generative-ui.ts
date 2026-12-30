import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  AI_CHECKLIST_ID,
  attemptSteps,
  buildClientFallbackInteractionUiSpec,
  INTERACTION_ARCHETYPES,
  sameText,
  type InteractionUiBlock,
} from "../shared/generative-ui-model";
import {
  ANSWER_INTENT_PARAMETER,
  OWNER_ANSWER_INTENTS,
  type OwnerAnswerIntent,
} from "../shared/owner-answer-intent";
import {
  interactionResponsePayloadSchema,
  interactionUiSpecSchema,
  sanitizeInteractionUiSpec,
  type DecisionCard,
  type EscalationItem,
  type InteractionResponsePayload,
  type InteractionUiSpec,
} from "../shared/model";
import type { ExecutiveCenterDb } from "./db";
import { completeWithAiServicesFailover } from "./critic";
import { publishSnapshot } from "./orchestrator";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";

/** Tool parameter `choiceIntents` of the tools that put a card in front of the owner. */
export const CHOICE_INTENTS_PARAMETER = {
  type: "array",
  description: "One entry per choice, in the same order.",
  items: ANSWER_INTENT_PARAMETER,
};

/** Checks and replies only. A figure from a model that measured nothing would be invented. */
const ENRICH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    checklistTitle: { type: "string" },
    checklistItems: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          label: { type: "string" },
          detail: { type: "string" },
        },
        required: ["label"],
      },
    },
    quickReplies: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          label: { type: "string" },
          value: { type: "string" },
          intent: ANSWER_INTENT_PARAMETER,
        },
        required: ["label", "value", "intent"],
      },
    },
  },
  required: ["checklistItems", "quickReplies"],
} as const;

/** What an agent has to know to write each block; the contract in model.ts checks it. */
const BLOCK_FORMATS: Record<InteractionUiBlock["type"], string> = {
  summary_header: "title, subtitle?, badge?, severity? (info|warn|critical)",
  metric_strip:
    "items (up to 6): {label, value, tone? (neutral|good|warn|danger), hint?}. Only numbers you checked",
  comparison_matrix:
    "options (up to 4): {id, title, summary, pros? [text], cons? [text], risk? (low|medium|high|critical), effort?, recommended?}. Each title repeats one entry of `choices` word for word",
  visual_compare:
    "mode (before_after|gallery), items (up to 6): {id, label, imagePath (absolute path of an image in the project), caption?, recommended?}",
  checklist_gate: "id, title, items (up to 12, 24 on a card): {id, label, detail?}",
  parameter_controls:
    "id, title?, controls (up to 8, 16 on a card): {id, kind (slider|number|toggle|segmented), label, defaultValue (a number, true|false, or a value of options), unit?, min?, max?, step?, options? [{value, label}]}. If the owner changes one, you get all values as he left them",
  structured_form:
    "id, title?, fields (up to 8, 16 on a card): {id, kind (text|textarea|select|multiselect|date), label, options? [text]}. Never ask for passwords, keys or codes",
  secure_handoff_action:
    "kind (credentials|login_2fa|payment|hardware_device|store_release), title, instructions [text] (up to 6), targetUrl? (public https address)",
  diff_or_code_preview: "title, snippet, filePath?",
  step_timeline: "title?, steps (up to 8): {actor, summary, outcome (tried|failed|passed|escalated)}",
  callout_banner: "tone (info|warn|danger|success), title, body",
  quick_reply_chips:
    "prompt?, chips (up to 6): {id, label, value, intent (continue|hold|recheck)}. `value` is what the owner sends, and he sees it. With `hold` the work stays on hold until he comes back. The card offers to defer by itself",
};

/** Tool parameter `uiSpec` of the tools that put a card in front of the owner. */
export const AGENT_UI_SPEC_PARAMETER = {
  type: "object",
  description: [
    "Optional layout of the card. Without it the card gets a standard layout, which suits most questions. `choices` are always shown.",
    "Write plain words in the owner's language for someone without technical knowledge, digits 0-9, no secrets. Titles up to 160 characters, texts up to 500.",
    "Blocks appear in your order:",
    ...Object.entries(BLOCK_FORMATS).map(([type, format]) => `- ${type}: ${format}`),
  ].join("\n"),
  properties: {
    archetype: { type: "string", enum: [...INTERACTION_ARCHETYPES] },
    blocks: {
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: {
        type: "object",
        properties: { type: { type: "string", enum: Object.keys(BLOCK_FORMATS) } },
        required: ["type"],
      },
    },
  },
  required: ["archetype", "blocks"],
};

/** The layout an agent wrote for its card, or what is wrong with it. */
export function parseAgentUiSpec(
  raw: unknown,
  ctx: { choices: readonly string[]; locale: "ar" | "en" },
): { spec: InteractionUiSpec | null; error: string | null } {
  if (raw === undefined || raw === null) return { spec: null, error: null };
  const refuse = (reasons: string[]) => ({
    spec: null,
    error: `INVALID_UI_SPEC: ${reasons.slice(0, 5).join("; ")}. The owner was not asked. Correct the layout or leave uiSpec out.`,
  });
  if (typeof raw !== "object" || Array.isArray(raw)) return refuse(["uiSpec must be an object"]);
  const candidate = { ...raw, version: 1, generatedBy: "agent_supplied", generatedAt: Date.now() };
  const spec = sanitizeInteractionUiSpec(candidate, ctx.locale);
  if (!spec) {
    const issues = interactionUiSpecSchema.safeParse(candidate).error?.issues ?? [];
    return refuse(issues.map((i) => `${i.path.join(".") || "uiSpec"}: ${i.message}`));
  }
  // The card takes its options from `choices`. One that is only in the layout would be missing.
  const unknown = spec.blocks
    .flatMap((b) => (b.type === "comparison_matrix" ? b.options : []))
    .filter((o) => ctx.choices.length > 0 && !ctx.choices.some((c) => sameText(c, o.title)));
  if (unknown.length > 0) {
    return refuse(unknown.map((o) => `comparison_matrix: "${o.title}" is not one of choices`));
  }
  // Two controls with one id change together, and the team would get one value for both.
  const steps = spec.blocks.flatMap((b) => (b.type === "checklist_gate" ? b.items : []));
  const controls = spec.blocks.flatMap((b) => (b.type === "parameter_controls" ? b.controls : []));
  const fields = spec.blocks.flatMap((b) => (b.type === "structured_form" ? b.fields : []));
  const ids = [
    ...steps.map((it) => `checklist_gate: id "${it.id}"`),
    ...controls.map((c) => `parameter_controls: id "${c.id}"`),
    ...fields.map((f) => `structured_form: id "${f.id}"`),
    ...spec.blocks.flatMap((b, at) =>
      b.type === "visual_compare" ? b.items.map((it) => `blocks.${at}.items: id "${it.id}"`) : [],
    ),
  ];
  const repeated = ids.filter((id, i) => ids.indexOf(id) < i);
  if (repeated.length > 0) return refuse(repeated.map((id) => `${id} is used twice`));
  // Everything on the card has to fit into one answer, or the owner could never send his.
  const tooMuch = interactionResponsePayloadSchema.safeParse({
    checklist: Object.fromEntries(steps.map((it) => [it.id, true])),
    parameters: Object.fromEntries(controls.map((c) => [c.id, 0])),
    formValues: Object.fromEntries(fields.map((f) => [f.id, ""])),
  }).error;
  if (tooMuch) return refuse(tooMuch.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  return { spec, error: null };
}

export function buildDeterministicInteractionUiSpec(ctx: {
  title: string;
  summary: string;
  whyNeeded?: string;
  category?: string;
  locale: "ar" | "en";
  isReview?: boolean;
  risk?: "low" | "medium" | "high" | "critical";
  options?: Array<{
    id: string;
    rank?: number;
    title: string;
    summary: string;
    pros?: string[];
    cons?: string[];
    risk?: "low" | "medium" | "high" | "critical";
    effort?: string;
    recommended?: boolean;
  }>;
  visuals?: Array<{
    id: string;
    label: string;
    imagePath?: string;
    previewUrl?: string;
    caption?: string;
    recommended?: boolean;
  }>;
  metrics?: Array<{
    label: string;
    value: string;
    tone?: "neutral" | "good" | "warn" | "danger";
    hint?: string;
  }>;
  codeSnippet?: { title: string; snippet: string; filePath?: string; language?: string; truncated?: boolean };
  steps?: Array<{ actor: string; summary: string; outcome: "tried" | "failed" | "passed" | "escalated" }>;
  targetUrl?: string;
}): InteractionUiSpec {
  const title = redactSensitiveText(ctx.title);
  const summary = redactSensitiveText(ctx.summary);
  const full = buildClientFallbackInteractionUiSpec({
    ...ctx,
    title,
    summary,
    ...(ctx.whyNeeded ? { whyNeeded: redactSensitiveText(ctx.whyNeeded) } : {}),
  });
  return (
    sanitizeInteractionUiSpec(full, ctx.locale) ??
    // Never hand back a layout the board contract rejects: one bad row fails every snapshot.
    buildClientFallbackInteractionUiSpec({ title, summary, locale: ctx.locale })
  );
}

export function buildEscalationUiSpec(
  esc: EscalationItem,
  taskTitle: string,
  locale: "ar" | "en",
): InteractionUiSpec {
  const options =
    esc.researchSolutions.length > 0
      ? esc.researchSolutions.map((sol) => ({
          id: `sol_${sol.rank}`,
          rank: sol.rank,
          title: redactSensitiveText(sol.title),
          summary: redactSensitiveText(sol.plainSummary),
          ...(sol.pros ? { pros: [redactSensitiveText(sol.pros)] } : {}),
          ...(sol.cons ? { cons: [redactSensitiveText(sol.cons)] } : {}),
          risk: sol.risk,
          ...(sol.effort ? { effort: redactSensitiveText(sol.effort) } : {}),
          recommended: Boolean(sol.recommended),
        }))
      : esc.choices.slice(0, 4).map((c, idx) => ({
          id: `choice_${idx + 1}`,
          rank: idx + 1,
          title: redactSensitiveText(c),
          summary: "",
          recommended: Boolean(esc.recommendedAction && c === esc.recommendedAction),
        }));

  const steps = attemptSteps(esc.attempts, locale).map((step) => ({
    ...step,
    summary: redactSensitiveText(step.summary).slice(0, 220),
  }));

  return buildDeterministicInteractionUiSpec({
    title: taskTitle,
    summary: esc.plainSummary || esc.obstacleSummary,
    whyNeeded: esc.whyHumanNeeded,
    locale,
    options: options.length > 0 ? options : undefined,
    steps: steps.length > 0 ? steps : undefined,
  });
}

export function buildDecisionUiSpec(
  card: DecisionCard,
  locale: "ar" | "en",
): InteractionUiSpec {
  const options =
    card.designOptions.length > 0
      ? card.designOptions.slice(0, 4).map((opt, idx) => ({
          id: opt.id,
          rank: idx + 1,
          title: redactSensitiveText(opt.title),
          summary: redactSensitiveText(opt.concept),
          ...(opt.uxStrengths ? { pros: [redactSensitiveText(opt.uxStrengths)] } : {}),
          ...(opt.tradeoffs ? { cons: [redactSensitiveText(opt.tradeoffs)] } : {}),
          recommended: opt.recommended || card.recommendedChoices.includes(opt.title),
        }))
      : card.choices.slice(0, 4).map((choice, idx) => ({
          id: `choice_${idx + 1}`,
          rank: idx + 1,
          title: redactSensitiveText(choice),
          summary: card.recommendedChoices.includes(choice) && card.recommendation
            ? redactSensitiveText(card.recommendation)
            : "",
          recommended: card.recommendedChoices.includes(choice),
        }));

  const visuals = card.designOptions
    .filter((o) => Boolean(o.previewPath))
    .slice(0, 4)
    .map((o) => ({
      id: o.id,
      label: redactSensitiveText(o.title),
      imagePath: o.previewPath ?? undefined,
      caption: redactSensitiveText(o.layout).slice(0, 180),
      recommended: o.recommended,
    }));

  return buildDeterministicInteractionUiSpec({
    title: card.prompt,
    summary: card.recommendation || card.prompt,
    category: card.category,
    locale,
    options: options.length > 0 ? options : undefined,
    visuals: visuals.length > 0 ? visuals : undefined,
  });
}

/**
 * Formats structured owner responses (checklist, sliders/toggles, form values, option pick)
 * into a concise, redacted context block appended when resuming an agent.
 */
export function formatInteractionResponsePayloadForPrompt(
  payload: InteractionResponsePayload | null | undefined,
): string {
  if (!payload) return "";
  // A key holds the words of the card. On one line, so a line break in them never looks like a tick.
  const words = (key: string) => redactSensitiveText(key.replace(/\s+/g, " "));
  const lines: string[] = [];
  if (payload.selectedOptionId) {
    lines.push(`Selected option ID: ${redactSensitiveText(payload.selectedOptionId).slice(0, 80)}`);
  }
  if (payload.checklist && Object.keys(payload.checklist).length > 0) {
    const items = Object.entries(payload.checklist)
      .slice(0, 24)
      .map(([k, v]) => `- [${v ? "x" : " "}] ${words(k)}`);
    lines.push("Owner checklist:", ...items);
  }
  if (payload.parameters && Object.keys(payload.parameters).length > 0) {
    const items = Object.entries(payload.parameters)
      .slice(0, 16)
      .map(([k, v]) => `- ${words(k)}: ${redactSensitiveText(String(v)).slice(0, 80)}`);
    lines.push("Owner parameters:", ...items);
  }
  if (payload.formValues && Object.keys(payload.formValues).length > 0) {
    const items = Object.entries(payload.formValues)
      .slice(0, 16)
      .map(([k, v]) => {
        const val = Array.isArray(v) ? v.join(", ") : String(v);
        return `- ${words(k)}: ${redactSensitiveText(val).slice(0, 240)}`;
      });
    lines.push("Owner form answers:", ...items);
  }
  if (payload.quickReply) {
    lines.push(`Quick reply: ${redactSensitiveText(payload.quickReply).slice(0, 400)}`);
  }
  if (payload.customNote) {
    lines.push(`Note: ${redactSensitiveText(payload.customNote).slice(0, 600)}`);
  }
  return lines.join("\n");
}

/**
 * Background AI enrichment (non-blocking, bounded, strict Zod validation).
 * Keeps deterministic UI immediately visible and upgrades only if item stays open & valid.
 */
export async function enrichInteractionUiSpecAsync(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  escalationId: string,
): Promise<void> {
  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete !== "function") return;
  const locale = db.getLocale();
  const ar = locale === "ar";

  const esc = db.getEscalation(escalationId);
  if (!esc || esc.level !== "human") return;
  const title = db.getTask(esc.taskId)?.title ?? esc.taskId;
  const summary = `${esc.plainSummary || esc.obstacleSummary}\n${esc.whyHumanNeeded}`;
  const baseSpec = esc.uiSpec ?? buildEscalationUiSpec(esc, title, locale);

  try {
    const prompt = [
      `Enhance an interactive task card in ${ar ? "clear plain Arabic using ONLY Western digits 0-9" : "plain English using Western digits 0-9"}.`,
      "NEVER request passwords, API keys, secrets, OTP, or credit cards.",
      "Keep all text concise and practical for a non-technical owner.",
      `Archetype: ${baseSpec.archetype}`,
      `Title: ${wrapUntrustedData("title", title, 240)}`,
      `Context: ${wrapUntrustedData("context", summary, 900)}`,
    ].join("\n\n");

    const raw = await completeWithAiServicesFailover(room, db, {
      logLabel: "Interaction UI enrichment",
      prompt,
      outputSchema: ENRICH_SCHEMA as unknown as Record<string, never>,
      reasoningEffort: "low",
      // Nobody waits for this. With 6 s no model ever finished: each question paid for two calls that were thrown away.
      timeoutMs: 60_000,
    });
    const obj = (raw ?? {}) as {
      checklistTitle?: string;
      checklistItems?: Array<{ label: string; detail?: string }>;
      quickReplies?: Array<{ label: string; value: string; intent?: OwnerAnswerIntent }>;
    };

    const nextBlocks = [...baseSpec.blocks];
    if (
      Array.isArray(obj.checklistItems) &&
      obj.checklistItems.length > 0 &&
      !nextBlocks.some((b) => b.type === "checklist_gate")
    ) {
      nextBlocks.push({
        type: "checklist_gate",
        id: AI_CHECKLIST_ID,
        title: redactSensitiveText(obj.checklistTitle || (ar ? "ما يجب أن تتأكد منه" : "What to check")).slice(0, 140),
        items: obj.checklistItems.slice(0, 6).map((it, idx) => ({
          id: `chk_${idx + 1}`,
          label: redactSensitiveText(it.label).slice(0, 180),
          ...(it.detail ? { detail: redactSensitiveText(it.detail).slice(0, 260) } : {}),
        })),
      });
    }
    if (Array.isArray(obj.quickReplies) && obj.quickReplies.length > 0) {
      const idx = nextBlocks.findIndex((b) => b.type === "quick_reply_chips");
      const block = {
        type: "quick_reply_chips" as const,
        prompt: ar ? "رد سريع مخصّص:" : "Tailored quick replies:",
        chips: obj.quickReplies.slice(0, 4).map((c, i) => ({
          id: `qr_${i + 1}`,
          label: redactSensitiveText(c.label).slice(0, 70),
          value: redactSensitiveText(c.value).slice(0, 360),
          tone: (i === 0 ? "primary" : "neutral") as "primary" | "neutral",
          ...(c.intent && OWNER_ANSWER_INTENTS.includes(c.intent) ? { intent: c.intent } : {}),
        })),
      };
      if (idx >= 0) nextBlocks[idx] = block;
      else nextBlocks.push(block);
    }

    const enriched = sanitizeInteractionUiSpec(
      {
        version: 1,
        archetype: baseSpec.archetype,
        generatedBy: "ai_enriched",
        headline: baseSpec.headline,
        blocks: nextBlocks.slice(0, 12),
        generatedAt: Date.now(),
      },
      locale,
    );
    if (!enriched) return;

    // The card may be closed by now, or an agent has given it a layout of its own.
    const cur = db.getEscalation(escalationId);
    if (cur?.level !== "human" || cur.uiSpec?.generatedBy === "agent_supplied") return;
    db.updateEscalationUiSpec(escalationId, enriched);
    publishSnapshot(room, db);
  } catch {
    // Silent fallback: deterministic UI is already persisted and visible.
  }
}
