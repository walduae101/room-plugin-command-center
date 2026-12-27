/**
 * Pure TypeScript (ZERO zod) declarative Generative UI model & client-safe synthesizer
 * for Command Center human-interaction surfaces.
 *
 * Security invariants:
 * - Zero raw HTML/JS from untrusted agent output.
 * - Zero secret/password/API-key inputs inside structured_form (converted to secure_handoff_action).
 * - Critical Approve/Reject/Apply/Undo actions stay in Trusted Chrome outside block payloads.
 * - Strictly Western digits (0-9) and safe http(s) / local preview references only.
 */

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
    checkedByDefault?: boolean;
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
  }>;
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
  generatedBy: "deterministic" | "ai_enriched" | "agent_supplied";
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

export type SmartHarnessStats = {
  conserveDowngrades: number;
  redeemUpgrades: number;
  accountRotations: number;
  uncensoredFallbacks: number;
  estimatedTokensSaved: number;
  activeAccountSwitches24h: number;
  healthyProviders: number;
  totalProviders: number;
};

export const SECRET_FIELD_PATTERN =
  /\b(password|passwd|passcode|pin|api[_-]?key|secret|private[_-]?key|access[_-]?token|auth[_-]?token|otp|2fa|cvv|cvc|credit[_-]?card|card[_-]?number|ssn|signing[_-]?key|keystore|bearer)\b|كلمة\s*(?:المرور|السر)|مفتاح\s*(?:api|سري|توقيع|خاص)|رمز\s*(?:التحقق|المرور|السري|otp)|بطاقة\s*(?:ائتمان|بنكية)/i;

const HARDWARE_RELEASE_RE =
  /\b(mac|xcode|ios|iphone|ipad|android\s*tv|physical\s+device|pixel|app\s*store|google\s*play|play\s*console|testflight|store\s+submission|release\s+build)\b|ماك|جهاز\s*mac|هاتف\s*(?:فعلي|حقيقي)|أجهزة\s*فعلية|متجر\s*(?:جوجل|آبل|تطبيقات)|رفع\s*للمتجر|نشر\s*(?:إنتاجي|حي|عام)/i;

const SECURE_HANDOFF_RE =
  /\b(2fa|otp|captcha|recaptcha|turnstile|login|sign[- ]?in|oauth|credential|api[- ]?key|secret|token|billing|payment|invoice|credit\s*card|subscription|paid\s+plan|ssh\s*key|signing\s*key|keystore)\b|تسجيل\s*دخول|مصادقة|رمز\s*(?:تحقق|التحقق)|كابتشا|كلمة\s*المرور|دفع|فوترة|اشتراك|بطاقة|مفتاح\s*(?:api|توقيع|سري)/i;

const PARAM_TUNING_RE =
  /\b(budget|concurrency|parallel|timeout|threshold|rollout|percent|percentage|limit|cap|retry|replicas|workers|latency|token\s*limit)\b|ميزانية|توازي|نسبة|حد\s*(?:أقصى|أدنى|يومي)|مهلة|تكرار|إطلاق\s*تدريجي|عتبة/i;

const VISUAL_DESIGN_RE =
  /\b(design|theme|palette|color|layout|mockup|screenshot|wireframe|typography|icon|logo|ui|ux|visual)\b|تصميم|ألوان|لون|تخطيط|شاشة|واجهة|شعار|أيقونة|خط|مظهر/i;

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
  const combined = `${input.title}\n${input.summary}\n${input.category ?? ""}`;
  if (input.hasVisuals || input.category === "design" || VISUAL_DESIGN_RE.test(combined)) {
    return "design_visual";
  }
  if (HARDWARE_RELEASE_RE.test(combined)) {
    return "hardware_release";
  }
  if (SECURE_HANDOFF_RE.test(combined)) {
    return "secure_handoff";
  }
  if (input.isReview || input.hasCodeSnippet) {
    return "code_review";
  }
  if (PARAM_TUNING_RE.test(combined)) {
    return "parameter_tuning";
  }
  if (CODE_REVIEW_RE.test(combined)) {
    return "code_review";
  }
  if (input.hasOptions || input.category === "architecture" || input.category === "scope") {
    return "architecture_tradeoff";
  }
  return "general_clarification";
}

export function isSafeUiUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/")) return !trimmed.startsWith("//");
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function hasAnySecretFieldHint(label: string, id: string): boolean {
  return SECRET_FIELD_PATTERN.test(label) || SECRET_FIELD_PATTERN.test(id);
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

  if (ctx.metrics && ctx.metrics.length > 0) {
    blocks.push({
      type: "metric_strip",
      items: ctx.metrics.slice(0, 6),
    });
  }

  if (archetype === "hardware_release") {
    blocks.push({
      type: "callout_banner",
      tone: "warn",
      title: ar ? "تحقق فعلي / متجر مطلوب" : "Hardware or store verification required",
      body:
        ctx.whyNeeded ||
        (ar
          ? "لا يستطيع الذكاء الاصطناعي توقيع التطبيقات أو تشغيلها على أجهزة فعلية غير متصلة."
          : "AI cannot sign store builds or verify on disconnected physical hardware."),
    });
    blocks.push({
      type: "checklist_gate",
      id: "chk_hw_release",
      title: ar ? "قائمة تحقق سريعة قبل الاعتماد" : "Quick pre-flight checklist",
      requireAll: false,
      items: [
        {
          id: "device_ready",
          label: ar ? "تجهيز الجهاز أو بيئة التوقيع المطلوبة" : "Target device or signing host ready",
          required: false,
        },
        {
          id: "build_verified",
          label: ar ? "تجربة النسخة فعلياً والتأكد من فتح الشاشات الأساسية" : "Build launched and core screens verified",
          required: false,
        },
        {
          id: "store_meta",
          label: ar ? "مراجعة الملاحظات والتحفظات قبل النشر العام" : "Review caveats before public release",
          required: false,
        },
      ],
    });
    blocks.push({
      type: "secure_handoff_action",
      kind: /store|play|testflight|متجر/i.test(`${ctx.title} ${ctx.summary}`)
        ? "store_release"
        : "hardware_device",
      title: ar ? "خطوات إتمام سريعة" : "Quick handoff steps",
      instructions: ar
        ? [
            "نفّذ الفحص أو التوقيع من جهازك أو جلسة Live Takeover.",
            "أشّر على البنود المكتملة في قائمة التحقق أعلاه.",
            "اضغط «تم التوفير — أعد التحقق» ليتابع الفريق تلقائياً.",
          ]
        : [
            "Complete the device check or signing in your host / Live Takeover.",
            "Tick completed checklist items above.",
            "Click 'Resource ready — re-verify' so agents resume automatically.",
          ],
      ...(isSafeUiUrl(ctx.targetUrl) ? { targetUrl: ctx.targetUrl } : {}),
    });
  } else if (archetype === "secure_handoff") {
    blocks.push({
      type: "callout_banner",
      tone: "danger",
      title: ar ? "إجراء آمن — لا تُدخل أسراراً هنا" : "Secure action — do not enter secrets here",
      body: ar
        ? "لحماية بياناتك، لا نطلب كلمات مرور أو مفاتيح API أو رموز 2FA داخل نماذج اللوحة. أكمل الإجراء داخل جلسة Cloudroom الآمنة."
        : "To protect your credentials, passwords, API keys, and 2FA codes are never collected in board forms. Complete this securely in Cloudroom.",
    });
    blocks.push({
      type: "secure_handoff_action",
      kind: /payment|billing|invoice|دفع|فوترة|اشتراك/i.test(`${ctx.title} ${ctx.summary}`)
        ? "payment"
        : /2fa|otp|captcha|تحقق|كابتشا|login|دخول/i.test(`${ctx.title} ${ctx.summary}`)
          ? "login_2fa"
          : "credentials",
      title: ar ? "تسليم آمن عبر Cloudroom" : "Secure Cloudroom handoff",
      instructions: ar
        ? [
            "افتح جلسة Live Takeover لإدخال البيانات مباشرة لدى المزوّد الرسمي.",
            "لا تُلصق أي مفتاح سري أو كلمة مرور في حقل الملاحظات.",
            "بعد الانتهاء، اضغط «تم التوفير — أعد التحقق الآن».",
          ]
        : [
            "Open Live Takeover to complete auth/billing directly with the provider.",
            "Never paste raw keys or passwords into the note field.",
            "Once complete, click 'Resource ready — re-verify'.",
          ],
      ...(isSafeUiUrl(ctx.targetUrl) ? { targetUrl: ctx.targetUrl } : {}),
    });
  } else if (archetype === "parameter_tuning") {
    blocks.push({
      type: "parameter_controls",
      id: "params_tuning",
      title: ar ? "اضبط القيم المناسبة" : "Tune parameters",
      controls: [
        {
          id: "priority_mode",
          kind: "segmented",
          label: ar ? "الأولوية" : "Priority",
          defaultValue: "balanced",
          options: [
            { value: "fast", label: ar ? "أسرع تنفيذ" : "Fastest" },
            { value: "balanced", label: ar ? "متوازن" : "Balanced" },
            { value: "safe", label: ar ? "أعلى أمان" : "Safest" },
          ],
        },
        {
          id: "rollout_pct",
          kind: "slider",
          label: ar ? "نسبة التطبيق التدريجي" : "Rollout percentage",
          unit: "%",
          min: 10,
          max: 100,
          step: 10,
          defaultValue: 100,
        },
        {
          id: "auto_resume",
          kind: "toggle",
          label: ar ? "متابعة التنفيذ تلقائياً بعد الحفظ" : "Resume agents automatically",
          defaultValue: true,
        },
      ],
    });
  }

  if (ctx.visuals && ctx.visuals.length > 0) {
    blocks.push({
      type: "visual_compare",
      mode: ctx.visuals.length === 2 ? "before_after" : "gallery",
      items: ctx.visuals.slice(0, 6),
    });
  }

  if (ctx.codeSnippet && ctx.codeSnippet.snippet.trim()) {
    blocks.push({
      type: "diff_or_code_preview",
      title: ctx.codeSnippet.title,
      ...(ctx.codeSnippet.filePath ? { filePath: ctx.codeSnippet.filePath } : {}),
      ...(ctx.codeSnippet.language ? { language: ctx.codeSnippet.language } : {}),
      snippet: ctx.codeSnippet.snippet.slice(0, 2400),
      ...(ctx.codeSnippet.truncated ? { truncated: true } : {}),
    });
  }

  if (ctx.options && ctx.options.length > 0 && archetype !== "secure_handoff") {
    blocks.push({
      type: "comparison_matrix",
      options: ctx.options.slice(0, 4),
    });
  }

  if (ctx.steps && ctx.steps.length > 0) {
    blocks.push({
      type: "step_timeline",
      title: ar ? "ماذا جرّب الفريق حتى الآن" : "What agents already tried",
      steps: ctx.steps.slice(0, 8),
    });
  }

  if (blocks.length === 0) {
    blocks.push({
      type: "summary_header",
      title: ctx.title,
      subtitle: ctx.summary,
      severity,
    });
  }

  if (!blocks.some((b) => b.type === "quick_reply_chips") && archetype !== "secure_handoff") {
    blocks.push({
      type: "quick_reply_chips",
      prompt: ar ? "رد سريع بنقرة واحدة:" : "1-tap quick reply:",
      chips: ar
        ? [
            {
              id: "approve_rec",
              label: "اعتمد الموصى به وأكمل",
              value: "اعتمد الخيار الموصى به وأكمل العمل فوراً مع التحقق.",
              tone: "primary",
            },
            {
              id: "defer_rest",
              label: "أجّل هذه النقطة وأكمل الباقي",
              value: "أجّل هذه الخطوة مؤقتاً وتابع جميع المهام المستقلة الأخرى دون توقف.",
              tone: "neutral",
            },
            {
              id: "ready_recheck",
              label: "تم التوفير — أعد التحقق",
              value: "تم توفير المطلوب — أعد التحقق الآن وحدّث الحالة.",
              tone: "neutral",
            },
          ]
        : [
            {
              id: "approve_rec",
              label: "Approve recommended & continue",
              value: "Approve the recommended option and continue immediately with verification.",
              tone: "primary",
            },
            {
              id: "defer_rest",
              label: "Defer & continue others",
              value: "Defer this step temporarily and continue all remaining independent tasks.",
              tone: "neutral",
            },
            {
              id: "ready_recheck",
              label: "Provided — re-verify",
              value: "Required resource is ready — re-verify now and update status.",
              tone: "neutral",
            },
          ],
    });
  }

  return {
    version: 1,
    archetype,
    generatedBy: "deterministic",
    headline: ctx.title.slice(0, 140),
    blocks: blocks.slice(0, 12),
    generatedAt: Date.now(),
  };
}
