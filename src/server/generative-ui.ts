import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  buildClientFallbackInteractionUiSpec,
  sanitizeInteractionUiSpec,
  type DecisionCard,
  type EscalationItem,
  type InteractionResponsePayload,
  type InteractionUiSpec,
} from "../shared/model";
import type { CommandCenterDb } from "./db";
import { publishSnapshot } from "./orchestrator";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";

const ENRICH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    headline: { type: "string" },
    checklistTitle: { type: "string" },
    checklistItems: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          detail: { type: "string" },
        },
        required: ["id", "label"],
      },
    },
    metrics: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          label: { type: "string" },
          value: { type: "string" },
          tone: { type: "string", enum: ["neutral", "good", "warn", "danger"] },
        },
        required: ["label", "value"],
      },
    },
    quickReplies: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          value: { type: "string" },
        },
        required: ["id", "label", "value"],
      },
    },
  },
  required: ["headline"],
} as const;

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
  const safe = buildClientFallbackInteractionUiSpec({
    ...ctx,
    title: redactSensitiveText(ctx.title),
    summary: redactSensitiveText(ctx.summary),
    ...(ctx.whyNeeded ? { whyNeeded: redactSensitiveText(ctx.whyNeeded) } : {}),
  });
  return sanitizeInteractionUiSpec(safe, ctx.locale) ?? safe;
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
          summary: idx === 0 && esc.recommendedAction ? redactSensitiveText(esc.recommendedAction) : "",
          recommended: Boolean(esc.recommendedAction && c === esc.recommendedAction),
        }));

  const steps = esc.attempts.slice(-6).map((a) => ({
    actor:
      a.level === "project_gm"
        ? locale === "ar"
          ? "مدير المشروع"
          : "Project GM"
        : a.level === "executive_gm"
          ? locale === "ar"
            ? "المدير التنفيذي"
            : "Executive GM"
          : a.level === "research_advisor"
            ? locale === "ar"
              ? "مستشار البحث"
              : "Research Advisor"
            : a.level === "owner"
              ? locale === "ar"
                ? "أنت"
                : "Owner"
              : a.level,
    summary: redactSensitiveText(a.summary).slice(0, 220),
    outcome: (a.action.includes("fail")
      ? "failed"
      : a.action.includes("escalat")
        ? "escalated"
        : "tried") as "tried" | "failed" | "passed" | "escalated",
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
  const lines: string[] = [];
  if (payload.selectedOptionId) {
    lines.push(`Selected option ID: ${redactSensitiveText(payload.selectedOptionId).slice(0, 80)}`);
  }
  if (payload.checklist && Object.keys(payload.checklist).length > 0) {
    const items = Object.entries(payload.checklist)
      .slice(0, 24)
      .map(([k, v]) => `- [${v ? "x" : " "}] ${redactSensitiveText(k).slice(0, 80)}`);
    lines.push("Owner checklist:", ...items);
  }
  if (payload.parameters && Object.keys(payload.parameters).length > 0) {
    const items = Object.entries(payload.parameters)
      .slice(0, 16)
      .map(([k, v]) => `- ${redactSensitiveText(k).slice(0, 60)}: ${redactSensitiveText(String(v)).slice(0, 80)}`);
    lines.push("Owner parameters:", ...items);
  }
  if (payload.formValues && Object.keys(payload.formValues).length > 0) {
    const items = Object.entries(payload.formValues)
      .slice(0, 16)
      .map(([k, v]) => {
        const val = Array.isArray(v) ? v.join(", ") : String(v);
        return `- ${redactSensitiveText(k).slice(0, 60)}: ${redactSensitiveText(val).slice(0, 240)}`;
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
 * Background AI enrichment (non-blocking, bounded 6s timeout, strict Zod validation).
 * Keeps deterministic UI immediately visible and upgrades only if item stays open & valid.
 */
export async function enrichInteractionUiSpecAsync(
  room: RoomPluginApi,
  db: CommandCenterDb,
  target:
    | { kind: "escalation"; id: string }
    | { kind: "decision"; id: string },
): Promise<void> {
  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete !== "function") return;
  const locale = db.getLocale();
  const ar = locale === "ar";

  let baseSpec: InteractionUiSpec | null = null;
  let title = "";
  let summary = "";
  if (target.kind === "escalation") {
    const esc = db.getEscalation(target.id);
    if (!esc || esc.level !== "human") return;
    const task = db.getTask(esc.taskId);
    title = task?.title ?? esc.taskId;
    summary = `${esc.plainSummary || esc.obstacleSummary}\n${esc.whyHumanNeeded}`;
    baseSpec = esc.uiSpec ?? buildEscalationUiSpec(esc, title, locale);
  } else {
    const dec = db.getSnapshot().decisions.find((d) => d.id === target.id);
    if (!dec || dec.status !== "open") return;
    title = dec.prompt;
    summary = dec.recommendation || dec.choices.join(" | ");
    baseSpec = dec.uiSpec ?? buildDecisionUiSpec(dec, locale);
  }

  try {
    const prompt = [
      `Enhance an interactive task card in ${ar ? "clear plain Arabic using ONLY Western digits 0-9" : "plain English using Western digits 0-9"}.`,
      "NEVER request passwords, API keys, secrets, OTP, or credit cards.",
      "Keep all text concise and practical for a non-technical owner.",
      `Archetype: ${baseSpec.archetype}`,
      `Title: ${wrapUntrustedData("title", title, 240)}`,
      `Context: ${wrapUntrustedData("context", summary, 900)}`,
    ].join("\n\n");

    const raw = await aiComplete({
      prompt,
      outputSchema: ENRICH_SCHEMA as unknown as Record<string, never>,
      reasoningEffort: "low",
      timeoutMs: 6_000,
    });
    const obj = (raw ?? {}) as {
      headline?: string;
      checklistTitle?: string;
      checklistItems?: Array<{ id: string; label: string; detail?: string }>;
      metrics?: Array<{ label: string; value: string; tone?: "neutral" | "good" | "warn" | "danger" }>;
      quickReplies?: Array<{ id: string; label: string; value: string }>;
    };

    const nextBlocks = [...baseSpec.blocks];
    if (Array.isArray(obj.metrics) && obj.metrics.length > 0 && !nextBlocks.some((b) => b.type === "metric_strip")) {
      nextBlocks.unshift({
        type: "metric_strip",
        items: obj.metrics.slice(0, 4).map((m) => ({
          label: redactSensitiveText(m.label).slice(0, 80),
          value: redactSensitiveText(m.value).slice(0, 80),
          ...(m.tone ? { tone: m.tone } : {}),
        })),
      });
    }
    if (
      Array.isArray(obj.checklistItems) &&
      obj.checklistItems.length > 0 &&
      !nextBlocks.some((b) => b.type === "checklist_gate")
    ) {
      nextBlocks.push({
        type: "checklist_gate",
        id: "chk_ai_enriched",
        title: redactSensitiveText(obj.checklistTitle || (ar ? "خطوات تحقق مخصصة" : "Tailored checks")).slice(0, 140),
        items: obj.checklistItems.slice(0, 6).map((it, idx) => ({
          id: (it.id || `chk_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || `chk_${idx + 1}`,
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
          id: (c.id || `qr_${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || `qr_${i + 1}`,
          label: redactSensitiveText(c.label).slice(0, 70),
          value: redactSensitiveText(c.value).slice(0, 360),
          tone: (i === 0 ? "primary" : "neutral") as "primary" | "neutral",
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
        headline: redactSensitiveText(obj.headline || baseSpec.headline || title).slice(0, 180),
        blocks: nextBlocks.slice(0, 12),
        generatedAt: Date.now(),
      },
      locale,
    );
    if (!enriched) return;

    if (target.kind === "escalation") {
      const cur = db.getEscalation(target.id);
      if (!cur || cur.level !== "human") return;
      db.updateEscalationUiSpec(target.id, enriched);
    } else {
      const cur = db.getSnapshot().decisions.find((d) => d.id === target.id);
      if (!cur || cur.status !== "open") return;
      db.updateDecisionUiSpec(target.id, enriched);
    }
    publishSnapshot(room, db);
  } catch {
    // Silent fallback: deterministic UI is already persisted and visible.
  }
}
