import {
  AI_CHECKLIST_ID,
  attemptSteps,
  buildClientFallbackInteractionUiSpec,
  humanizeTechnicalText,
  sameText,
  STANDARD_QUICK_REPLIES,
  type ComparisonOptionItem,
  type DecisionCard,
  type DesignOption,
  type EscalationItem,
  type InteractionResponsePayload,
  type InteractionUiBlock,
  type InteractionUiSpec,
  type QuickReplyChipsBlock,
} from "../shared/ui-model";
import type { OwnerAct } from "../server/held-actions";
import { refuses, type OwnerAnswerIntent } from "../shared/owner-answer-intent";
import { findOwnerGate } from "../shared/owner-gates";
import { saidNo, type HisPress } from "../shared/owner-meaning";
import { arabic } from "../shared/arabic";

export type QuickReply = QuickReplyChipsBlock["chips"][number];

/** One option as it stands on the card, together with exactly what choosing it sends. */
export type AnswerOption = ComparisonOptionItem & {
  /** The stored text of the option; `title` may be a plainer wording of it. */
  value: string;
  solutionRank?: number;
  /** What this answer does with the work, where the adviser said it. */
  intent?: OwnerAnswerIntent;
  /** What the team receives when the owner picks this option, where the title does not say it all. */
  order?: string;
  /** The id the asking agent gave this option in its own layout. */
  agentId?: string;
  design?: DesignOption;
};

/** What the owner sees (`spec`) and what each part of it means as an answer. */
export type AnswerLayout = {
  locale: "ar" | "en";
  spec: InteractionUiSpec;
  options: AnswerOption[];
  replies: QuickReply[];
  multi: boolean;
};

export type AnswerDraft = {
  /** Chosen option ids, or null while the owner has not touched the options. */
  picked: readonly string[] | null;
  replyId: string | null;
  /** Checklist, parameters and form values the owner changed himself. */
  payload: InteractionResponsePayload;
};

export const EMPTY_ANSWER_DRAFT: AnswerDraft = { picked: null, replyId: null, payload: {} };

export type ResolvedAnswer = {
  label: string;
  options: AnswerOption[];
  reply: QuickReply | null;
  payload: InteractionResponsePayload | null;
};

type AnswerResolution =
  | { answer: ResolvedAnswer; missing: null }
  | { answer: null; missing: "nothing_chosen" | "options_changed" };

const MAX_CHOICE_CHARS = 160;

/** Each text stands on the card once. */
function distinct<T>(items: readonly T[], textOf: (item: T) => string): T[] {
  return items.filter(
    (item, i) => items.findIndex((other) => sameText(textOf(other), textOf(item))) === i,
  );
}

/** The text is part of the id, so an answer that was reworded never inherits an old pick. */
function answerId(prefix: string, text: string): string {
  return `${prefix}:${text}`;
}

/**
 * A step, a control or a field is known by its words, followed by the id its author gave it. So a
 * tick never passes to a step the owner has not read, and the team reads what he has ticked.
 */
function withWordsInIds(block: InteractionUiBlock): InteractionUiBlock {
  const named = <T extends { id: string; label: string }>(it: T): T => ({ ...it, id: `${it.label} (${it.id})` });
  if (block.type === "checklist_gate") return { ...block, items: block.items.map(named) };
  if (block.type === "parameter_controls") return { ...block, controls: block.controls.map(named) };
  if (block.type === "structured_form") return { ...block, fields: block.fields.map(named) };
  return block;
}

/** Plain wording per choice; two choices never end up with the same label. */
function plainTitles(choices: readonly string[], ar: boolean): string[] {
  const plain = choices.map((c) => humanizeTechnicalText(c, ar).plain || c);
  return plain.map((p, i) => (plain.filter((q) => sameText(p, q)).length > 1 ? choices[i]! : p));
}

function layoutOptions(spec: InteractionUiSpec): ComparisonOptionItem[] {
  return spec.blocks.flatMap((b) => (b.type === "comparison_matrix" ? b.options : []));
}

/**
 * The options of the card itself decide what can be chosen. A layout supplied by the asking
 * agent only adds its details to the option with the same text; it is the source of the options
 * when the card has none of its own.
 */
function mergeAgentOptions(own: AnswerOption[], spec: InteractionUiSpec): AnswerOption[] {
  const fromLayout = layoutOptions(spec);
  if (own.length === 0) {
    return distinct(fromLayout, (o) => o.title).map((opt) => ({
      ...opt,
      id: answerId(opt.id, opt.title),
      value: opt.title,
      agentId: opt.id,
    }));
  }
  if (spec.generatedBy !== "agent_supplied") return own;
  const merged = own.map((opt) => {
    const extra = fromLayout.find((o) => sameText(o.title, opt.value));
    return extra ? { ...extra, ...opt, summary: extra.summary || opt.summary, agentId: extra.id } : opt;
  });
  if (merged.some((opt) => opt.recommended)) return merged;
  return merged.map((opt) => ({
    ...opt,
    recommended: fromLayout.some((o) => o.recommended && sameText(o.title, opt.value)),
  }));
}

/** Design options carry their own picture, so the same picture is not shown a second time. */
function withoutDesignPictures(
  spec: InteractionUiSpec,
  designs: readonly DesignOption[],
): InteractionUiSpec {
  if (designs.length === 0) return spec;
  return {
    ...spec,
    blocks: spec.blocks.flatMap((b): InteractionUiBlock[] => {
      if (b.type !== "visual_compare") return [b];
      const items = b.items.filter(
        (it) =>
          !designs.some(
            (d) => d.id === it.id || (Boolean(it.imagePath) && d.previewPath === it.imagePath),
          ),
      );
      return items.length > 0 ? [{ ...b, items }] : [];
    }),
  };
}

/** Replies the board itself wrote into a stored layout; `approve_rec` only in earlier versions. */
const BOARD_REPLY_IDS = ["defer_rest", "ready_recheck", "approve_rec"];

/**
 * The board's own layout is built anew, in the language and by the rules of now. From a stored
 * one only what cannot be built here is kept: the whole layout of an agent, the facts the server
 * collected, or the checklist and the replies an AI added to ours. The standard replies stay
 * beside them, so the owner can always defer.
 */
function currentLayout(
  stored: InteractionUiSpec | null | undefined,
  standard: InteractionUiSpec,
): InteractionUiSpec {
  if (stored?.generatedBy === "agent_supplied" || stored?.generatedBy === "board_report") {
    const replies = standard.blocks.filter((b) => b.type === "quick_reply_chips");
    return { ...stored, blocks: [...stored.blocks, ...replies] };
  }
  if (stored?.generatedBy !== "ai_enriched") return standard;
  const added = stored.blocks.flatMap((b): InteractionUiBlock[] => {
    if (b.type === "checklist_gate" && b.id === AI_CHECKLIST_ID) return [b];
    if (b.type !== "quick_reply_chips") return [];
    return [{ ...b, chips: b.chips.filter((chip) => !BOARD_REPLY_IDS.includes(chip.id)) }];
  });
  return { ...standard, generatedBy: "ai_enriched", blocks: [...standard.blocks, ...added] };
}

function composeLayout(
  locale: "ar" | "en",
  base: InteractionUiSpec,
  own: AnswerOption[],
  multi: boolean,
  keepReply: (chip: QuickReply) => boolean,
): AnswerLayout {
  const options = mergeAgentOptions(own, base);
  const agentLayout = base.generatedBy === "agent_supplied";
  const chipBlocks = base.blocks.flatMap((b) => (b.type === "quick_reply_chips" ? [b] : []));
  const replies = distinct(
    chipBlocks.flatMap((b) => b.chips).filter(
      (chip) =>
        keepReply(chip) &&
        !options.some((o) => sameText(o.value, chip.label) || sameText(o.value, chip.value)),
    ),
    (chip) => chip.label,
  ).map((chip) => ({ ...chip, id: answerId(chip.id, chip.value) }));

  const blocks: InteractionUiBlock[] = [];
  let optionsPlaced = options.length === 0;
  const placeOptions = () => {
    if (!optionsPlaced) blocks.push({ type: "comparison_matrix", options });
    optionsPlaced = true;
  };
  for (const block of base.blocks) {
    if (block.type === "comparison_matrix") {
      placeOptions();
      continue;
    }
    if (block.type === "quick_reply_chips") continue;
    // The card already shows its own title and text above a layout we generated.
    if (block.type === "summary_header" && !agentLayout) continue;
    if (block.type === "step_timeline") placeOptions();
    blocks.push(withWordsInIds(block));
  }
  placeOptions();
  if (replies.length > 0) blocks.push({ ...chipBlocks[0]!, chips: replies });
  return { locale, spec: { ...base, blocks }, options, replies, multi };
}

/** Layout and options of a card that waits for the owner. */
export function buildOwnerCardLayout(
  esc: EscalationItem,
  taskTitle: string,
  locale: "ar" | "en",
  /** Quick replies the surface already offers as a button of its own. */
  ownButtons: readonly string[] = [],
): AnswerLayout {
  const ar = locale === "ar";
  const options: AnswerOption[] = esc.researchSolutions.map((sol) => ({
    id: answerId(`sol_${sol.rank}`, `${sol.title}\n${sol.executionPlan}`),
    value: sol.title,
    solutionRank: sol.rank,
    ...(sol.intent ? { intent: sol.intent } : {}),
    ...(sameText(sol.executionPlan, sol.title) ? {} : { order: sol.executionPlan }),
    title: sol.title,
    summary: sol.plainSummary,
    ...(sol.pros ? { pros: [sol.pros] } : {}),
    ...(sol.cons ? { cons: [sol.cons] } : {}),
    risk: sol.risk,
    ...(sol.effort ? { effort: sol.effort } : {}),
    recommended: sol.recommended,
  }));
  const researched = options.length > 0;
  const advice = esc.recommendedAction.trim();
  const texts = distinct(
    researched || !advice || esc.choices.some((c) => sameText(c, advice))
      ? esc.choices
      : [advice, ...esc.choices],
    (text) => text,
  ).filter((text) => !options.some((o) => sameText(o.value, text)));
  const titles = plainTitles(texts, ar);
  texts.forEach((text, i) =>
    options.push({
      id: answerId("choice", text),
      value: text,
      title: titles[i]!,
      ...(sameText(text, titles[i]!) ? {} : { order: text }),
      summary: "",
      recommended: !researched && sameText(text, advice),
    }),
  );

  const standard = buildClientFallbackInteractionUiSpec({
    title: taskTitle,
    summary: esc.plainSummary || esc.obstacleSummary,
    whyNeeded: esc.whyHumanNeeded,
    locale,
    options,
    steps: attemptSteps(esc.attempts, locale),
  });
  return composeLayout(
    locale,
    currentLayout(esc.uiSpec, standard),
    options,
    false,
    (chip) => !ownButtons.includes(chip.id),
  );
}

/** Layout and options of a question or a design choice. */
export function buildQuestionLayout(card: DecisionCard, locale: "ar" | "en"): AnswerLayout {
  const isRecommended = (text: string) => card.recommendedChoices.some((r) => sameText(r, text));
  const options: AnswerOption[] = card.designOptions.map((design) => ({
    id: answerId(`design_${design.id}`, design.title),
    value: design.title,
    title: design.title,
    summary: design.concept,
    ...(design.uxStrengths ? { pros: [design.uxStrengths] } : {}),
    ...(design.tradeoffs ? { cons: [design.tradeoffs] } : {}),
    recommended: design.recommended || isRecommended(design.title),
    design,
  }));
  for (const choice of card.choices) {
    if (options.some((o) => sameText(o.value, choice))) continue;
    options.push({
      id: answerId("choice", choice),
      value: choice,
      title: choice,
      summary: "",
      recommended: isRecommended(choice),
    });
  }
  const standard = buildClientFallbackInteractionUiSpec({
    title: card.prompt,
    summary: card.recommendation || card.prompt,
    category: card.category,
    locale,
    options,
  });
  const spec = withoutDesignPictures(currentLayout(card.uiSpec, standard), card.designOptions);
  const asksForResource = spec.archetype === "secure_handoff" || spec.archetype === "hardware_release";
  return composeLayout(
    locale,
    spec,
    options,
    card.selectionMode === "multi",
    // A card of looks has a wait of its own, which says that nothing is built until then.
    (chip) => card.allowManual && (chip.id !== "ready_recheck" || asksForResource) && (chip.id !== "defer_rest" || card.designOptions.length === 0),
  );
}

/**
 * The words a quick reply sends, where its button says something else. The board's own replies send
 * the same in a longer sentence, so they need none.
 */
export function replyWords(reply: QuickReply): string | null {
  const ours = [...STANDARD_QUICK_REPLIES.ar, ...STANDARD_QUICK_REPLIES.en];
  if (ours.some((own) => own.label === reply.label && own.value === reply.value)) return null;
  return sameText(reply.label, reply.value) ? null : reply.value;
}

/**
 * What he agrees to with an answer, each part in the words he sends and reads. An option that refuses
 * agrees to nothing, but it covers only itself: neither the answer beside it, nor an order behind it.
 * What he writes himself is all in here: only a plain no is taken out of it, by `ownerGateOf`.
 */
export function agreedTo({ options, reply }: ResolvedAnswer): string[] {
  return [
    ...options.flatMap(({ value, title, summary, order = "", intent }) => {
      const waits = intent === "hold" || refuses(value);
      return [
        { words: value, read: `${title}\n${summary}`, waits },
        // What the team does while it waits is no agreement, unless its own words pay, publish or the like.
        { words: order, read: "", waits: refuses(order) || (waits && findOwnerGate(order, "answer") === "none") },
      ];
    }),
    { words: reply?.value ?? "", read: reply?.label ?? "", waits: reply?.intent === "hold" || (reply?.id !== "written" && refuses(reply?.value ?? "")) },
  ]
    .filter(({ words, waits }) => words.trim() && !waits)
    .map(({ words, read }) => `${words}\n${read}`);
}

/** The options shown as selected right now. The answer is made from this list and nothing else. */
export function selectedOptions(layout: AnswerLayout, draft: AnswerDraft): AnswerOption[] {
  if (draft.replyId) return [];
  if (draft.picked) return layout.options.filter((o) => draft.picked!.includes(o.id));
  const recommended = layout.options.filter((o) => o.recommended);
  return layout.multi ? recommended : recommended.slice(0, 1);
}

/** Selects an option, or ticks and unticks it on a question with several answers. */
export function pickOption(layout: AnswerLayout, draft: AnswerDraft, id: string): AnswerDraft {
  const current = selectedOptions(layout, draft).map((o) => o.id);
  const picked = !layout.multi
    ? [id]
    : current.includes(id)
      ? current.filter((x) => x !== id)
      : [...current, id];
  return { ...draft, picked, replyId: null };
}

/** Only values of controls that are on screen, plus the agent's own id for the chosen option. */
export function answerPayload(
  layout: AnswerLayout,
  options: AnswerOption[],
  payload: InteractionResponsePayload,
): InteractionResponsePayload | null {
  const out: InteractionResponsePayload = {};
  const agentId = options.length === 1 ? options[0]!.agentId : undefined;
  if (agentId) out.selectedOptionId = agentId;
  for (const block of layout.spec.blocks) {
    if (block.type === "checklist_gate") {
      for (const { id } of block.items) {
        const ticked = payload.checklist?.[id];
        if (ticked !== undefined) out.checklist = { ...out.checklist, [id]: ticked };
      }
    } else if (block.type === "parameter_controls") {
      for (const { id, options: names } of block.controls) {
        const value = payload.parameters?.[id];
        const name = names?.find((o) => o.value === String(value))?.label;
        if (value !== undefined) out.parameters = { ...out.parameters, [id]: name ?? value };
      }
    } else if (block.type === "structured_form") {
      for (const { id } of block.fields) {
        const value = payload.formValues?.[id];
        if (value !== undefined) out.formValues = { ...out.formValues, [id]: value };
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The one place that turns the card on screen into an answer. When the pick is missing or no
 * longer on screen there is no answer, and the caller must not send anything.
 */
export function resolveOwnerAnswer(layout: AnswerLayout, draft: AnswerDraft): AnswerResolution {
  if (draft.replyId) {
    const reply = layout.replies.find((r) => r.id === draft.replyId);
    if (!reply) return { answer: null, missing: "options_changed" };
    return {
      answer: { label: reply.label, options: [], reply, payload: answerPayload(layout, [], draft.payload) },
      missing: null,
    };
  }
  const options = selectedOptions(layout, draft);
  if (draft.picked && options.length < draft.picked.length) {
    return { answer: null, missing: "options_changed" };
  }
  if (options.length === 0) return { answer: null, missing: "nothing_chosen" };
  return {
    answer: {
      label: options.map((o) => o.title).join(layout.locale === "ar" ? arabic`، ` : ", "),
      options,
      reply: null,
      payload: answerPayload(layout, options, draft.payload),
    },
    missing: null,
  };
}

/** An answer in the owner's own words, or in the words of a button that stands for them. `options`: what he chose with them. */
export function writtenAnswer(
  layout: AnswerLayout,
  text: string,
  label: string,
  payload: InteractionResponsePayload,
  options: AnswerOption[] = [],
): ResolvedAnswer {
  return {
    label,
    options,
    reply: { id: "written", label, value: text },
    payload: answerPayload(layout, options, payload),
  };
}

/** What answering a question sends. `pressed`: what he pressed when he was asked what his own words mean. */
export const questionAct = (id: string, answer: ResolvedAnswer, pressed?: HisPress): OwnerAct => ({
  kind: "answer",
  id,
  selectedChoices: answer.options.map((o) => o.value),
  manualAnswer: answer.reply?.value ?? null,
  ...(pressed ? { pressed } : {}),
  ...(answer.payload ? { responsePayload: answer.payload } : {}),
});

/** What these options take of the room for his words. A longer one travels in the same field as they do. */
export const roomFor = (options: readonly AnswerOption[]): number =>
  options.reduce((n, { value }) => n + (value.length > MAX_CHOICE_CHARS ? value.length + 1 : 0), 0);

/** The server keeps the title beside the number, so a solution is found again after the team has listed others. */
export function obstacleAct(id: string, answer: ResolvedAnswer, pressed?: HisPress): OwnerAct {
  const option = answer.options[0];
  const words = answer.reply?.value ?? "";
  const payload = answer.payload ? { responsePayload: answer.payload } : {};
  // Beside a number the server does not pass his words on.
  if (option?.solutionRank !== undefined && !words) {
    return { kind: "solution", id, solutionRank: option.solutionRank, ...payload };
  }
  const fits = option !== undefined && option.value.length <= MAX_CHOICE_CHARS;
  // What he has just refused must not stand in front of his words as if he had written it.
  const isRefused = saidNo(pressed) && pressed?.matter !== "none";
  const guidance = [fits || isRefused ? "" : option?.value, words].filter(Boolean).join("\n");
  return {
    kind: "solution",
    id,
    ...(fits ? { choice: option.value } : {}),
    ...(guidance ? { manualGuidance: guidance } : {}),
    ...(pressed ? { pressed } : {}),
    ...payload,
  };
}
