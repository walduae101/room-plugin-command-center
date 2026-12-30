/**
 * Pure TypeScript (ZERO zod) declarative Generative UI model & client-safe synthesizer
 * for Executive Center human-interaction surfaces.
 *
 * Security invariants:
 * - Zero raw HTML/JS from untrusted agent output.
 * - Zero secret/password/API-key inputs inside structured_form (converted to secure_handoff_action).
 * - Critical Approve/Reject/Apply/Undo actions stay in Trusted Chrome outside block payloads.
 * - Strictly Western digits (0-9). Links and outside pictures only lead to public https addresses.
 */

import type { OwnerAnswerIntent } from "./owner-answer-intent";
import { webAddress } from "./web-address";
import { arabic } from "./arabic";

export const INTERACTION_ARCHETYPES = [
  "design_visual",
  "hardware_release",
  "secure_handoff",
  "architecture_tradeoff",
  "parameter_tuning",
  "code_review",
  "general_clarification",
] as const;

export type InteractionArchetype = (typeof INTERACTION_ARCHETYPES)[number];

export type SummaryHeaderBlock = {
  type: "summary_header";
  title: string;
  subtitle?: string;
  badge?: string;
  severity?: "info" | "warn" | "critical";
};

export type MetricStripBlock = {
  type: "metric_strip";
  items: Array<{
    label: string;
    value: string;
    tone?: "neutral" | "good" | "warn" | "danger";
    hint?: string;
  }>;
};

export type ComparisonOptionItem = {
  id: string;
  rank?: number;
  title: string;
  summary: string;
  pros?: string[];
  cons?: string[];
  risk?: "low" | "medium" | "high" | "critical";
  effort?: string;
  recommended?: boolean;
  ctaLabel?: string;
};

export type ComparisonMatrixBlock = {
  type: "comparison_matrix";
  options: ComparisonOptionItem[];
};

export type VisualCompareBlock = {
  type: "visual_compare";
  mode: "before_after" | "gallery";
  items: Array<{
    id: string;
    label: string;
    imagePath?: string;
    previewUrl?: string;
    caption?: string;
    recommended?: boolean;
  }>;
};

export type ChecklistGateBlock = {
  type: "checklist_gate";
  id: string;
  title: string;
  requireAll?: boolean;
  items: Array<{
    id: string;
    label: string;
    detail?: string;
    required?: boolean;
  }>;
};

export type ParameterControlItem = {
  id: string;
  kind: "slider" | "toggle" | "segmented" | "number";
  label: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  defaultValue: number | boolean | string;
  options?: Array<{ value: string; label: string }>;
};

export type ParameterControlsBlock = {
  type: "parameter_controls";
  id: string;
  title?: string;
  controls: ParameterControlItem[];
};

export type StructuredFormField = {
  id: string;
  kind: "text" | "textarea" | "select" | "multiselect" | "date";
  label: string;
  placeholder?: string;
  required?: boolean;
  options?: string[];
  defaultValue?: string | string[];
};

export type StructuredFormBlock = {
  type: "structured_form";
  id: string;
  title?: string;
  fields: StructuredFormField[];
};

export type SecureHandoffActionBlock = {
  type: "secure_handoff_action";
  kind: "credentials" | "login_2fa" | "payment" | "hardware_device" | "store_release";
  title: string;
  instructions: string[];
  targetUrl?: string;
  takeoverKind?: string;
  resumeLabel?: string;
};

export type DiffOrCodePreviewBlock = {
  type: "diff_or_code_preview";
  title: string;
  filePath?: string;
  language?: string;
  snippet: string;
  truncated?: boolean;
};

export type StepTimelineBlock = {
  type: "step_timeline";
  title?: string;
  steps: Array<{
    actor: string;
    summary: string;
    outcome: "tried" | "failed" | "passed" | "escalated";
  }>;
};

export type CalloutBannerBlock = {
  type: "callout_banner";
  tone: "info" | "warn" | "danger" | "success";
  title: string;
  body: string;
};

export type QuickReplyChipsBlock = {
  type: "quick_reply_chips";
  prompt?: string;
  chips: Array<{
    id: string;
    label: string;
    value: string;
    tone?: "primary" | "neutral";
    intent?: OwnerAnswerIntent;
  }>;
};

/** The quick replies of a card whose layout brings none of its own. */
export const STANDARD_QUICK_REPLIES: Record<"ar" | "en", QuickReplyChipsBlock["chips"]> = {
  ar: [
    {
      id: "defer_rest",
      label: arabic`أكملوا من دون هذا`,
      value: arabic`أجّل هذه الخطوة مؤقتاً وتابع جميع المهام المستقلة الأخرى دون توقف.`,
      tone: "neutral",
      intent: "hold",
    },
    {
      id: "ready_recheck",
      label: arabic`صار جاهزاً، أكملوا الآن`,
      value: arabic`تم توفير المطلوب — أعد التحقق الآن وحدّث الحالة.`,
      tone: "neutral",
      intent: "recheck",
    },
  ],
  en: [
    {
      id: "defer_rest",
      label: "Go on without this",
      value: "Defer this step temporarily and continue all remaining independent tasks.",
      tone: "neutral",
      intent: "hold",
    },
    {
      id: "ready_recheck",
      label: "It is ready, go on now",
      value: "Required resource is ready — re-verify now and update status.",
      tone: "neutral",
      intent: "recheck",
    },
  ],
};

export type InteractionUiBlock =
  | SummaryHeaderBlock
  | MetricStripBlock
  | ComparisonMatrixBlock
  | VisualCompareBlock
  | ChecklistGateBlock
  | ParameterControlsBlock
  | StructuredFormBlock
  | SecureHandoffActionBlock
  | DiffOrCodePreviewBlock
  | StepTimelineBlock
  | CalloutBannerBlock
  | QuickReplyChipsBlock;

export type InteractionUiSpec = {
  version: 1;
  archetype: InteractionArchetype;
  /** `board_report`: facts the server collected for this question, which no screen can work out again. */
  generatedBy: "deterministic" | "ai_enriched" | "agent_supplied" | "board_report";
  headline?: string;
  blocks: InteractionUiBlock[];
  generatedAt: number;
};

export type InteractionResponsePayload = {
  selectedOptionId?: string;
  checklist?: Record<string, boolean>;
  parameters?: Record<string, number | boolean | string>;
  formValues?: Record<string, string | string[]>;
  quickReply?: string;
  customNote?: string;
};

export const SECRET_FIELD_PATTERN =
  /\b(password|passwd|passcode|pin|api[_-]?key|secret|private[_-]?key|access[_-]?token|auth[_-]?token|otp|2fa|cvv|cvc|credit[_-]?card|card[_-]?number|ssn|signing[_-]?key|keystore|bearer)\b|كلمة\s*(?:المرور|السر)|مفتاح\s*(?:api|سري|توقيع|خاص)|رمز\s*(?:التحقق|المرور|السري|otp)|بطاقة\s*(?:ائتمان|بنكية)/i;

const raw = String.raw;

/**
 * Whole words only. `\b` does not know Arabic letters, so the usual prefixes and endings are
 * spelled out here: «بالتصميم» is «تصميم», but «خطوة» is not «خط» and «إشعارات» is not «شعار».
 */
function words(english: string, arabic: string): string {
  const prefix = raw`(?:^|[^\p{L}\p{N}])[وف]?(?:لل|[بكل]?(?:ال)?)`;
  const ending = raw`(?:ات|ا|ه|ها|هم|نا|ك|ي|ية)?(?![\p{L}\p{N}])`;
  return raw`(?:\b(?:${english})\b|${prefix}(?:${arabic})${ending})`;
}

const VISUAL_DESIGN_RE = new RegExp(
  words(
    raw`designs?|themes?|palettes?|colou?rs?|layouts?|mock-?ups?|screenshots?|wireframes?|typography|fonts?|icons?|logos?|ui|ux|visuals?`,
    raw`تصميم|تصاميم|لون|ألوان|شعار|أيقون(?:ة|ات)|مظهر|واجه(?:ة|ات)(?!\s+برمج)|تخطيط\s+(?:ال)?(?:صفحة|شاشة|واجهة)|(?:نوع|حجم|شكل)\s+(?:ال)?خط(?:وط)?`,
  ),
  "iu",
);

/** A device or a store step that no agent can do itself. */
const NEEDS_DEVICE_RE = new RegExp(
  words(
    raw`(?:physical|real)\s+(?:devices?|phones?|hardware)|testflight|play\s*console|store\s+submission|code[- ]?signing`,
    raw`(?:جهاز|أجهزة|هاتف|هواتف)\p{L}*(?:\s+[a-z][a-z0-9 ]{0,30})?\s+(?:ال)?(?:فعلي|حقيقي)ة?|جهاز\s*mac|رفع\s+(?:إلى\s+ال|لل)متجر`,
  ),
  "iu",
);

/** Products and stores a card may name for many reasons. */
const DEVICE_OR_STORE_NAME_RE = new RegExp(
  words(
    raw`mac|xcode|ios|iphone|ipad|android\s*tv|pixel|app\s*store|google\s*play|release\s+build`,
    raw`ماك|متجر\s+(?:جوجل|آبل|(?:ال)?تطبيقات)|نشر\s+(?:إنتاجي|حي|عام)`,
  ),
  "iu",
);

const CREDENTIAL = words(
  raw`2fa|otp|(?:re)?captcha|turnstile|(?:verification|security|one[- ]time|login|sign[- ]in)\s+codes?|pass(?:word|code|phrase)s?|credentials?|(?:api|ssh|private|secret|signing|licen[cs]e)[- ]?keys?|keystore|(?:api|access|auth)[- ]tokens?|paid\s+plans?`,
  raw`كابتشا|رمز\s+(?:ال)?(?:تحقق|مرور|سري|دخول)|كلم(?:ة|ات)\s+(?:ال)?(?:مرور|سر)|(?:مفتاح|مفاتيح)\s+(?:ال)?(?:api|ssh|سري|توقيع|خاص|ترخيص)|اشتراك\p{L}*\s+مدفوع`,
);
const SIGN_IN_OR_PAYMENT = words(
  raw`log[- ]?in|sign[- ]?in|payments?|invoices?|bills?|subscriptions?|credit\s*cards?`,
  raw`تسجيل\s+(?:ال)?دخول|مصادقة|دفع|دفعة|فاتورة|فواتير|اشتراك|بطاقة\s+(?:ال)?(?:ائتمان|ائتمانية|بنكية|دفع)`,
);
const DO_IT = words(
  raw`enter|paste|provide|supply|solve|pay|renew|complete|re-?authenticate|waiting\s+for|blocked\s+by`,
  raw`أدخل|ادخل|إدخال|ألصق|وفر|توفير|ادفع|سدد|سداد|جدد|تجديد|أكمل|إكمال|إتمام|حل|مطلوب|مطلوبة|يلزم|تلزم|بانتظار|ينقص|انتهت\s+صلاحية`,
);
const NEEDS_IT = words(raw`needs?|requires?|missing`, raw`نحتاج|يحتاج|تحتاج|يتطلب|تتطلب`);
const IS_MISSING = words(
  raw`required|needed|missing|expired|declined|overdue|rejected|blocks`,
  raw`مطلوب|مطلوبة|ناقص|ناقصة|مفقود|مفقودة|منتهي|منتهية|مرفوض|مرفوضة|انتهى|انتهت`,
);
const SAME_SENTENCE = raw`[^.!?؟\n]{0,40}?`;
/** The card asks for a code, a sign-in or a payment. Naming the billing page is not a request. */
const SECURE_REQUEST_RE = new RegExp(
  [
    `(?:${DO_IT}|${NEEDS_IT})${SAME_SENTENCE}${CREDENTIAL}`,
    `${DO_IT}${SAME_SENTENCE}${SIGN_IN_OR_PAYMENT}`,
    `(?:${CREDENTIAL}|${SIGN_IN_OR_PAYMENT})${SAME_SENTENCE}${IS_MISSING}`,
    raw`(?:^|[.!:\n]\s*|\b(?:please|must|you)\s+)(?:sign|log)\s*in\b`,
    raw`(?:^|[^\p{L}\p{N}])[وف]?سجل\s+(?:ال)?دخول`,
  ].join("|"),
  "iu",
);
const ASKS_THE_OWNER_RE = /\b(?:can|could|would|will)\s+you\b|\bplease\b|يمكنك|تستطيع|بإمكانك|فضلك/iu;
/** "You need not send the password", up to the end of its clause: it says what nobody asks for. */
const NOT_NEEDED_RE = new RegExp(
  words(
    raw`(?:not|never|no|don['’]?t|doesn['’]?t|won['’]?t)\s+(?:\p{L}+\s+){0,2}?(?:need(?:s|ed)?|requires?|required|asks?)|needn['’]?t`,
    raw`(?:لا|لن|لم)\s+(?:نحتاج|يحتاج|تحتاج|يتطلب|تتطلب|نطلب|يطلب|تطلب|يلزم|تلزم|حاجة|داعي)`,
  ) + raw`[^.!?؟\n،,;؛:]*`,
  "giu",
);

function asksForSecretOrPayment(text: string): boolean {
  // A question is answered on the card itself, unless it asks the owner to do the step.
  const statements = text
    .replace(/[^.!?؟\n]+[?؟]?|[?؟]/g, (s) => (/[?؟]$/.test(s) && !ASKS_THE_OWNER_RE.test(s) ? "\n" : s))
    .replace(NOT_NEEDED_RE, "\n");
  return SECURE_REQUEST_RE.test(statements);
}

const PARAM_TUNING_RE = new RegExp(
  words(
    raw`budgets?|concurrency|parallelism|thresholds?|rollouts?|replicas`,
    raw`ميزاني(?:ة|ات)|عتبة|إطلاق\s+(?:ال)?تدريجي|حد\s+(?:ال)?(?:أقصى|أدنى|يومي)`,
  ),
  "iu",
);
const ROLLOUT_RE = /\brollouts?\b|تدريجي/iu;

const CODE_REVIEW_RE =
  /\b(diff|patch|commit|pr|pull\s*request|review|merge|typecheck|lint|unit\s*test|refactor|code)\b|مراجعة\s*(?:كود|فنية)|دمج|تعديل\s+كود|فحص|اختبار/i;

export function classifyInteractionArchetype(input: {
  title: string;
  summary: string;
  category?: string;
  hasVisuals?: boolean;
  hasOptions?: boolean;
  hasCodeSnippet?: boolean;
  isReview?: boolean;
}): InteractionArchetype {
  // Vowel signs are optional in Arabic text and would hide a word from the patterns.
  const text = `${input.title}\n${input.summary}\n${input.category ?? ""}`
    .normalize("NFC")
    .replace(/\p{M}+/gu, "");
  if (input.hasVisuals || input.category === "design") return "design_visual";
  if (asksForSecretOrPayment(text)) return "secure_handoff";
  if (NEEDS_DEVICE_RE.test(text)) return "hardware_release";
  if (VISUAL_DESIGN_RE.test(text)) return "design_visual";
  // On a card with choices the choices are the layout, whatever else its text mentions.
  if (!input.hasOptions && DEVICE_OR_STORE_NAME_RE.test(text)) return "hardware_release";
  if (input.isReview || input.hasCodeSnippet) return "code_review";
  if (!input.hasOptions && PARAM_TUNING_RE.test(text)) return "parameter_tuning";
  if (!input.hasOptions && CODE_REVIEW_RE.test(text)) return "code_review";
  if (input.hasOptions || input.category === "architecture" || input.category === "scope") {
    return "architecture_tradeoff";
  }
  return "general_clarification";
}

export function hasAnySecretFieldHint(label: string, id: string): boolean {
  return SECRET_FIELD_PATTERN.test(label) || SECRET_FIELD_PATTERN.test(id);
}

/** Whether two options of a card are the same option. */
export function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) === norm(b);
}

/** Shortens text to a contract limit and shows that it was shortened. */
function clipText(text: string, max: number): string {
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** The checklist an AI added to a layout of the board; the board never writes this id itself. */
export const AI_CHECKLIST_ID = "chk_ai_enriched";

const LEVEL_NAMES: Record<string, { ar: string; en: string }> = {
  project_gm: { ar: arabic`مدير المشروع`, en: "Project GM" },
  executive_gm: { ar: arabic`المدير التنفيذي`, en: "Executive GM" },
  research_advisor: { ar: arabic`مستشار البحث`, en: "Research Advisor" },
  owner: { ar: arabic`أنت`, en: "Owner" },
};

/** What the team tried before it asked the owner, as steps of the card's timeline. */
export function attemptSteps(
  attempts: ReadonlyArray<{ level: string; action: string; summary: string }>,
  locale: "ar" | "en",
): StepTimelineBlock["steps"] {
  return attempts.slice(-6).map((a) => ({
    actor: LEVEL_NAMES[a.level]?.[locale] ?? a.level,
    summary: a.summary,
    outcome: a.action.includes("fail")
      ? "failed"
      : a.action.includes("escalat")
        ? "escalated"
        : "tried",
  }));
}

/**
 * Pure client-safe deterministic builder that synthesizes a tailored InteractionUiSpec
 * in 0ms for any legacy escalation, decision card, human-only task, takeover, or review card.
 */
export function buildClientFallbackInteractionUiSpec(ctx: {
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
  const ar = ctx.locale === "ar";
  const title = clipText(ctx.title, 200) || (ar ? arabic`قرار مطلوب منك` : "Your decision is needed");
  const archetype = classifyInteractionArchetype({
    title: ctx.title,
    summary: `${ctx.summary}\n${ctx.whyNeeded ?? ""}`,
    category: ctx.category,
    hasVisuals: Boolean(ctx.visuals && ctx.visuals.length > 0),
    hasOptions: Boolean(ctx.options && ctx.options.length >= 2),
    hasCodeSnippet: Boolean(ctx.codeSnippet?.snippet),
    isReview: ctx.isReview,
  });

  const blocks: InteractionUiBlock[] = [];
  const severity: "info" | "warn" | "critical" =
    ctx.risk === "critical" || ctx.risk === "high"
      ? "critical"
      : archetype === "secure_handoff" || archetype === "hardware_release"
        ? "warn"
        : "info";

  const metrics = (ctx.metrics ?? []).filter((m) => m.label.trim() && m.value.trim());
  if (metrics.length > 0) {
    blocks.push({
      type: "metric_strip",
      items: metrics.slice(0, 6).map((m) => ({
        ...m,
        label: clipText(m.label, 80),
        value: clipText(m.value, 80),
        ...(m.hint ? { hint: clipText(m.hint, 160) } : {}),
      })),
    });
  }

  if (archetype === "hardware_release") {
    blocks.push({
      type: "callout_banner",
      tone: "warn",
      title: ar ? arabic`يحتاج جهازك أو حسابك` : "Needs your device or your account",
      body: ar ? arabic`لا يستطيع الفريق القيام بهذه الخطوة من دونك.` : "The team cannot do this step without you.",
    });
    blocks.push({
      type: "checklist_gate",
      id: "chk_hw_release",
      title: ar ? arabic`قبل أن تجيب` : "Before you answer",
      requireAll: false,
      items: [
        {
          id: "device_ready",
          label: ar ? arabic`الجهاز المطلوب جاهز` : "The device is ready",
          required: false,
        },
        {
          id: "build_verified",
          label: ar ? arabic`جرّبتُ التطبيق وفتحتُ شاشاته الأساسية` : "I have tried the app and opened its main screens",
          required: false,
        },
        {
          id: "store_meta",
          label: ar ? arabic`قرأتُ ما لم يكتمل بعد` : "I have read what is still open",
          required: false,
        },
      ],
    });
    blocks.push({
      type: "secure_handoff_action",
      kind: /store|play|testflight|متجر/i.test(`${ctx.title} ${ctx.summary}`)
        ? "store_release"
        : "hardware_device",
      title: ar ? arabic`ما عليك فعله` : "What you have to do",
      instructions: ar
        ? [
            arabic`نفّذ هذه الخطوة على جهازك.`,
            arabic`علّم ما انتهيت منه في القائمة أعلاه.`,
            arabic`بعد الانتهاء تابع من أزرار هذه البطاقة.`,
          ]
        : [
            "Do this step on your own device.",
            "Tick what is done in the list above.",
            "When you are done, go on with the buttons on this card.",
          ],
      ...(webAddress(ctx.targetUrl) ? { targetUrl: ctx.targetUrl } : {}),
    });
  } else if (archetype === "secure_handoff") {
    blocks.push({
      type: "callout_banner",
      tone: "danger",
      title: ar ? arabic`لا تكتب كلمات المرور هنا` : "Do not write passwords here",
      body: ar
        ? arabic`اكتبها بنفسك في صفحة الخدمة. الفريق لا يحتاجها.`
        : "Enter them yourself on the page of the service. The team does not need them.",
    });
    blocks.push({
      type: "secure_handoff_action",
      kind: /payment|billing|invoice|دفع|فوترة|اشتراك/i.test(`${ctx.title} ${ctx.summary}`)
        ? "payment"
        : /2fa|otp|captcha|تحقق|كابتشا|login|دخول/i.test(`${ctx.title} ${ctx.summary}`)
          ? "login_2fa"
          : "credentials",
      title: ar ? arabic`ما عليك فعله` : "What you have to do",
      instructions: ar
        ? [
            arabic`سجّل الدخول أو ادفع بنفسك في صفحة الخدمة.`,
            arabic`بعد الانتهاء تابع من أزرار هذه البطاقة.`,
          ]
        : [
            "Sign in or pay yourself on the page of the service.",
            "When you are done, go on with the buttons on this card.",
          ],
      ...(webAddress(ctx.targetUrl) ? { targetUrl: ctx.targetUrl } : {}),
    });
  } else if (archetype === "parameter_tuning") {
    blocks.push({
      type: "parameter_controls",
      id: "params_tuning",
      title: ar ? arabic`اضبط القيم المناسبة` : "Tune parameters",
      controls: [
        {
          id: "priority_mode",
          kind: "segmented",
          label: ar ? arabic`الأولوية` : "Priority",
          defaultValue: "balanced",
          options: [
            { value: "fast", label: ar ? arabic`أسرع تنفيذ` : "Fastest" },
            { value: "balanced", label: ar ? arabic`متوازن` : "Balanced" },
            { value: "safe", label: ar ? arabic`أعلى أمان` : "Safest" },
          ],
        },
        ...(ROLLOUT_RE.test(`${ctx.title} ${ctx.summary}`)
          ? [
              {
                id: "rollout_pct",
                kind: "slider" as const,
                label: ar ? arabic`نسبة التطبيق التدريجي` : "Rollout percentage",
                unit: "%",
                min: 10,
                max: 100,
                step: 10,
                defaultValue: 100,
              },
            ]
          : []),
      ],
    });
  }

  const visuals = (ctx.visuals ?? []).filter(
    (v) => v.id && v.id.length <= 80 && v.label.trim() && (v.imagePath?.length ?? 0) <= 600,
  );
  if (visuals.length > 0) {
    blocks.push({
      type: "visual_compare",
      mode: visuals.length === 2 ? "before_after" : "gallery",
      items: visuals.slice(0, 6).map((v) => ({
        ...v,
        label: clipText(v.label, 120),
        ...(v.caption ? { caption: clipText(v.caption, 240) } : {}),
      })),
    });
  }

  if (ctx.codeSnippet && ctx.codeSnippet.snippet.trim()) {
    blocks.push({
      type: "diff_or_code_preview",
      title: clipText(ctx.codeSnippet.title, 160) || (ar ? arabic`معاينة التغيير` : "Change preview"),
      ...(ctx.codeSnippet.filePath ? { filePath: ctx.codeSnippet.filePath } : {}),
      ...(ctx.codeSnippet.language ? { language: ctx.codeSnippet.language } : {}),
      snippet: ctx.codeSnippet.snippet.slice(0, 2400),
      ...(ctx.codeSnippet.truncated ? { truncated: true } : {}),
    });
  }

  const options = (ctx.options ?? []).filter((o) => o.id && o.id.length <= 80 && o.title.trim());
  if (options.length > 0) {
    blocks.push({
      type: "comparison_matrix",
      options: options.slice(0, 4).map((o) => ({
        ...o,
        title: clipText(o.title, 160),
        summary: clipText(o.summary, 500),
        ...(o.pros ? { pros: o.pros.slice(0, 4).map((p) => clipText(p, 320)) } : {}),
        ...(o.cons ? { cons: o.cons.slice(0, 4).map((c) => clipText(c, 320)) } : {}),
        ...(o.effort ? { effort: clipText(o.effort, 80) } : {}),
      })),
    });
  }

  const steps = (ctx.steps ?? []).filter((s) => s.actor.trim() && s.summary.trim());
  if (steps.length > 0) {
    blocks.push({
      type: "step_timeline",
      title: ar ? arabic`ماذا جرّب الفريق حتى الآن` : "What agents already tried",
      steps: steps.slice(0, 8).map((s) => ({
        ...s,
        actor: clipText(s.actor, 80),
        summary: clipText(s.summary, 260),
      })),
    });
  }

  if (blocks.length === 0) {
    blocks.push({
      type: "summary_header",
      title,
      subtitle: clipText(ctx.summary, 600),
      severity,
    });
  }

  blocks.push({
    type: "quick_reply_chips",
    prompt: ar ? arabic`رد سريع:` : "Quick reply:",
    chips: STANDARD_QUICK_REPLIES[ar ? "ar" : "en"].map((chip) => ({ ...chip })),
  });

  return {
    version: 1,
    archetype,
    generatedBy: "deterministic",
    headline: clipText(title, 140),
    blocks: blocks.slice(0, 12),
    generatedAt: Date.now(),
  };
}
