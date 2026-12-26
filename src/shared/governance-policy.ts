/**
 * Pure, zero-zod Executive Governance & Zero-Blame Shield policy.
 * Safe for both browser bundles and server modules.
 */

export const REVIEW_LANES = ["owner", "gm_review", "executive_review"] as const;
export type ReviewLane = (typeof REVIEW_LANES)[number];

export const BLOCKED_KINDS = [
  "none",
  "gm_dependency_hold",
  "gm_recovering",
  "owner_hold",
] as const;
export type BlockedKind = (typeof BLOCKED_KINDS)[number];
export type BlockedHandlingMode =
  | "owner_manual"
  | "gm_waiting_hold"
  | "gm_recovering";

/**
 * Pure check: returns true when a task has remaining non-done, non-review steps
 * and every single remaining step is explicitly marked `blocked` (dependency hold).
 */
export function hasOnlyBlockedRemainingSteps(
  steps: readonly { taskId: string; status: string }[],
  taskId: string,
): boolean {
  const remaining = steps.filter(
    (step) =>
      step.taskId === taskId &&
      step.status !== "done" &&
      step.status !== "review",
  );
  return remaining.length > 0 && remaining.every((step) => step.status === "blocked");
}

/**
 * Classifies how a `stage === "blocked"` task without an open escalation should be handled:
 * - `owner_manual`: `supervised`, `pausedByOwner`, or `human`-owned task (shows Restart button).
 * - `gm_waiting_hold`: intentional dependency hold supervised by GM (hidden from owner badge).
 * - `gm_recovering`: unexpected failure/orphan in autonomous mode (auto-escalated to GM).
 */
export function classifyBlockedTaskHandling(input: {
  task: {
    id: string;
    ownerKind: string;
    lastError: string | null;
    blockedKind?: BlockedKind;
  };
  project: { autonomyMode?: string; pausedByOwner?: boolean } | null | undefined;
  subtasks: readonly { taskId: string; status: string }[];
}): BlockedHandlingMode {
  const mode = input.project?.autonomyMode ?? "supervised";
  const isAutonomous =
    (mode === "autopilot_gated" || mode === "full_autonomous") &&
    !input.project?.pausedByOwner;
  if (!isAutonomous || input.task.ownerKind === "human") {
    return "owner_manual";
  }
  if (
    input.task.blockedKind === "gm_dependency_hold" ||
    (!input.task.lastError?.trim() &&
      hasOnlyBlockedRemainingSteps(input.subtasks, input.task.id))
  ) {
    return "gm_waiting_hold";
  }
  return "gm_recovering";
}

export const OWNER_GATE_CATEGORIES = [
  "none",
  "financial_spend",
  "live_public_release",
  "physical_hardware_or_keys",
  "legal_or_policy",
  "final_launch_signoff",
] as const;
export type OwnerGateCategory = (typeof OWNER_GATE_CATEGORIES)[number];

export const OWNER_GATE_LABELS_AR: Record<OwnerGateCategory, string> = {
  none: "عمل تقني داخلي",
  financial_spend: "إنفاق مالي / فوترة",
  live_public_release: "نشر حي أو متاجر",
  physical_hardware_or_keys: "أجهزة أو مفاتيح توقيع",
  legal_or_policy: "قرار قانوني / ترخيص",
  final_launch_signoff: "اعتماد الإطلاق النهائي",
};

export const OWNER_GATE_LABELS_EN: Record<OwnerGateCategory, string> = {
  none: "Internal engineering",
  financial_spend: "Financial spend / billing",
  live_public_release: "Live public / store release",
  physical_hardware_or_keys: "Physical hardware / signing keys",
  legal_or_policy: "Legal / license decision",
  final_launch_signoff: "Final launch sign-off",
};

const HARD_FAILURE_RE =
  /لا يمكن اعتماد|لا يمكن تمرير|الأدلة متعارضة|غائبة|فشل\s+\d|فشل\s+(?:Android|iOS|بناء|اختبار|التحقق|الدمج|الحذف)|أخفقت|لا توجد حزمة|لا يوجد أرشيف|غير مكتمل|غير جاهز|missing evidence|cannot approve|failed\s+\d|failing tests/i;

const HOLD_MARKER_RE =
  /\bHOLD\b|التحقق المستقل مطلوب|معلّق حتى|متوقفة حتى|بانتظار دمج|بانتظار تأكيد المالك/i;

/**
 * Detects whether a task's review package still represents a HOLD, failed check,
 * conflicting evidence, or missing deliverable — so it must NEVER be presented
 * to a non-technical owner as a ready "Approve" button.
 *
 * Benign local-only notes such as "استمرار HOLD دون نشر" on a task whose Critic
 * verdict is explicitly `pass` with zero failures/missing artifacts do NOT trip HOLD.
 */
export function detectHoldOrIncompleteEvidence(input: {
  title?: string;
  criticSummary?: string;
  criticVerdict?: string;
  evidenceSummaries?: readonly string[];
  caveats?: readonly string[];
  ar?: boolean;
}): { isHold: boolean; reason: string } {
  const ar = input.ar !== false;
  const criticSummary = (input.criticSummary ?? "").trim();
  const verdict = input.criticVerdict ?? "none";
  const allNotes = [
    criticSummary,
    ...(input.evidenceSummaries ?? []),
    ...(input.caveats ?? []),
  ]
    .filter(Boolean)
    .join("\n");

  if (HARD_FAILURE_RE.test(criticSummary)) {
    return {
      isHold: true,
      reason: ar
        ? "تتضمن المراجعة فجوة أو فشلاً أو نقصاً في الأدلة — تحتاج مراجعة GM قبل أي اعتماد."
        : "Review reports a gap, failure, or missing evidence — requires GM review before approval.",
    };
  }

  const hasHardFailureInNotes = HARD_FAILURE_RE.test(allNotes);
  const criticExplicitlyPassed =
    verdict === "pass" && !hasHardFailureInNotes;

  if (criticExplicitlyPassed) {
    return { isHold: false, reason: "" };
  }

  if (hasHardFailureInNotes) {
    return {
      isHold: true,
      reason: ar
        ? "الأدلة تشير إلى اختبار فاشل أو ملف غير جاهز — يُحظر الاعتماد المباشر."
        : "Evidence indicates a failing test or missing deliverable — direct approval blocked.",
    };
  }

  if (HOLD_MARKER_RE.test(allNotes)) {
    return {
      isHold: true,
      reason: ar
        ? "المهمة لا تزال في حالة HOLD أو بانتظار تحقق إضافي — أُحيلت لمراجعة GM."
        : "Task is still on HOLD or awaiting extra verification — routed to GM review.",
    };
  }

  return { isHold: false, reason: "" };
}

const READONLY_OR_LOCAL_EXCLUSION_RE =
  /\b(cost\s+audit|audit|inventory|local|simulation|mock|dry[- ]run|read[- ]only)\b|جرد\s+مسارات\s+التكلفة|عزل\s+التمويل|بدون\s+رسوم|مجانية|محاكاة\s+محلية|محلياً|محليا|بناء\s+ويب\s+مستقل|تدقيق|جرد\b/i;

const FINANCIAL_SPEND_RE =
  /\b(billing|charge|invoice|paid\s+plan|credit\s+card|payment|subscription|paid\s+api)\b|207\s*رصيد|فوترة\s+حقيقية|دفع\s+مالي|اشتراك\s+مدفوع|شراء\s+خطة|رسوم\s+مدفوعة/i;

const LIVE_PUBLIC_RELEASE_RE =
  /\b(deploy\s+prod|production\s+release|publish\s+to\s+(play|app\s*store|prod)|store\s+submission|drop\s+table|delete\s+prod|open\s+ssh|firewall)\b|نشر\s+(حي|إنتاجي|عام)|إرسال\s+النسخ\s+المعتمدة|رفع\s+للمتجر|إطلاق\s+للجمهور|خادم\s+حي/i;

const PHYSICAL_OR_KEYS_RE =
  /\b(ssh\s*key|signing\s*key|2fa|otp|physical\s+(device|iphone|mac|phone)|biometric)\b|مفتاح\s+توقيع|شهادة\s+توقيع|جهاز\s+فعلي|هاتفين\s+فعلي|جهاز\s+Mac|ربط\s+iPhone\s+للاختبار|توقيع\s+فعلي/i;

const LEGAL_OR_POLICY_RE =
  /\b(legal|license\s+decision|copyright|trademark|privacy\s+policy\s+sign|terms\s+of\s+service)\b|حقوق\s+(الملكية|التوزيع|النشر)|ترخيص\s+قانوني|قرار\s+قانوني/i;

const FINAL_LAUNCH_SIGNOFF_RE =
  /\b(final\s+owner\s+sign[- ]?off|final\s+launch\s+approval)\b|الاعتماد\s+النهائي\s+(?:للإطلاق|لإطلاق(?:\s+المشروع)?)|إقرار\s+الإطلاق\s+النهائي/i;

/**
 * Strictly isolates the 5 exclusive owner business/trust gates (Decision 1. أ).
 * Internal engineering work (local builds, JSON/SHA/DLL/TAP audits, RTL/PDF/map fixes,
 * simulations, code fixes, prep tasks) returns `requiresOwner: false`.
 */
export function classifyOwnerBusinessGate(input: {
  title: string;
  targetOutcome?: string;
  description?: string;
  riskLevel?: string;
  ownerKind?: string;
  ar?: boolean;
}): { requiresOwner: boolean; category: OwnerGateCategory; reason: string } {
  const ar = input.ar !== false;
  const title = (input.title ?? "").trim();
  const body = `${title}\n${input.targetOutcome ?? ""}`;
  const isPrepOnly =
    /تجهيز\s+تطبيق|إعداد\s+خطة|مراجعة\s+مستقلة|مراجعة\s+البلاغات|تتبع\s+مصادر|تجميع\s+جرد|إصلاح\s+تداخل|عزل\s+اتجاه|تصحيح\s+عزل|منع\s+البدء|منع\s+استعادة/i.test(
      title,
    );
  const isExcludedInternal =
    isPrepOnly ||
    (READONLY_OR_LOCAL_EXCLUSION_RE.test(title) &&
      !/نشر\s+حي|إرسال\s+النسخ|open\s+ssh|207\s*رصيد|فوترة\s+حقيقية/i.test(title));

  if (FINAL_LAUNCH_SIGNOFF_RE.test(body)) {
    return {
      requiresOwner: true,
      category: "final_launch_signoff",
      reason: ar
        ? "يتطلب قرارك النهائي لإطلاق المشروع."
        : "Requires your final sign-off to launch the project.",
    };
  }

  if (LEGAL_OR_POLICY_RE.test(body) && !isPrepOnly) {
    return {
      requiresOwner: true,
      category: "legal_or_policy",
      reason: ar
        ? "يتطلب قراراً قانونياً أو موافقة ترخيص من المالك."
        : "Requires a legal or licensing decision from the owner.",
    };
  }

  if (FINANCIAL_SPEND_RE.test(body) && !/عزل\s+التمويل|بدون\s+رسوم|مجانية|جرد\s+مسارات\s+التكلفة/i.test(title)) {
    return {
      requiresOwner: true,
      category: "financial_spend",
      reason: ar
        ? "يتضمن تكلفة مالية أو اشتراكاً مدفوعاً يحتاج موافقتك."
        : "Involves financial spend or a paid subscription requiring your approval.",
    };
  }

  if (LIVE_PUBLIC_RELEASE_RE.test(body) && !isExcludedInternal) {
    return {
      requiresOwner: true,
      category: "live_public_release",
      reason: ar
        ? "يتضمن نشراً حياً أو إرسالاً للمتاجر أو تعديلاً إنتاجياً لا يُنفّذ بلا موافقتك."
        : "Involves a live release, store submission, or production change requiring your approval.",
    };
  }

  if (PHYSICAL_OR_KEYS_RE.test(body) && !isExcludedInternal) {
    return {
      requiresOwner: true,
      category: "physical_hardware_or_keys",
      reason: ar
        ? "يحتاج جهازاً فعلياً أو مفتاح توقيع أو تحققاً ثنائياً لا يملكه إلا المالك."
        : "Requires physical hardware, signing keys, or 2FA held exclusively by the owner.",
    };
  }

  return { requiresOwner: false, category: "none", reason: "" };
}

/**
 * Strips raw developer jargon, IDs, SHAs, and internal file paths so owner-facing
 * summaries stay concise, readable, and free of confusing implementation noise.
 */
export function humanizeTechnicalText(
  raw: string,
  ar = true,
): { plain: string; hadJargon: boolean } {
  const original = (raw ?? "").trim();
  if (!original) return { plain: "", hadJargon: false };

  let text = original;
  const jargonPatterns = [
    /XcodeBuildMCP/gi,
    /spawn\s+xcrun\s+ENOENT/gi,
    /\b(?:esc|task|sub|ev|dec|ms|seat)_[a-z0-9_]+\b/gi,
    /\b[0-9a-f]{7,40}\b/gi,
    /\.gm\/[^\s،,.;)]+/gi,
    /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|apk|aab|dll)/gi,
    /\b[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|dll)\b/gi,
    /\b(?:MemoryDb|trapServices|getDoc|core\.autocrlf=true|no-llm-wasm|Windows junction|TAP|DTO|ENOENT|xcrun|DEX|JVM|BOM|FCM|SHA-256)\b/gi,
    /\b\d+\/\d+\s*(?:حالات|بند)?\s*(?:في\s+)?(?:trapServices|MemoryDb)/gi,
  ];

  let hadJargon = false;
  for (const re of jargonPatterns) {
    if (re.test(text)) hadJargon = true;
    re.lastIndex = 0;
  }

  if (/XcodeBuildMCP|spawn\s+xcrun\s+ENOENT/i.test(text)) {
    const costMention = /207/.test(text)
      ? ar
        ? " (خيار Cloudroom Mac السحابي مكلّف: 207 رصيد/دقيقة)"
        : " (Cloudroom Mac costs 207 credits/min)"
      : "";
    return {
      plain: ar
        ? `لا يوجد جهاز Mac متصل حالياً لتوقيع وبناء نسخة iPhone؛ يُرجى تحديد مسار جهاز Mac أو فريق مخوّل أو تأجيل نسخة iPhone مؤقتاً.${costMention}`
        : `No Mac is currently connected to build and sign the iPhone app. Choose a Mac/team option or defer iOS for now.${costMention}`,
      hadJargon: true,
    };
  }

  text = text
    .replace(/\b(?:esc|task|sub|ev|dec|ms|seat)_[a-z0-9_]+\b/gi, "")
    .replace(/\.gm\/[^\s،,.;)]+/gi, "")
    .replace(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|apk|aab|dll)/gi, "")
    .replace(/\b[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|dll)\b/gi, "")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "")
    .replace(/XcodeBuildMCP|spawn\s+xcrun\s+ENOENT|core\.autocrlf=true|no-llm-wasm|Windows junction/gi, "")
    .replace(/\b(?:MemoryDb|trapServices|getDoc|TAP|ENOENT|xcrun|DEX|JVM|BOM|SHA-256)\b/gi, "")
    .replace(/(?:دليل|بصمة|متابعة|المرجع)\s*[:.]?\s*(?=[.،,]|$)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.،,؛:])/g, "$1")
    .replace(/^[\s.،,؛:-]+|[\s.،,؛:-]+$/g, "")
    .trim();

  if (!text) {
    return {
      plain: ar
        ? "ملخّص تقني محوّل لمراجعة المدير التنفيذي؛ التفاصيل الخام متاحة داخل قسم المطورين."
        : "Technical summary simplified for executive review; raw details remain in the developer section.",
      hadJargon: true,
    };
  }

  const clipped = text.length > 280 ? `${text.slice(0, 277).trim()}...` : text;
  return { plain: clipped, hadJargon };
}
