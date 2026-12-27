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
  "morning_quarantine",
] as const;

const ANDROID_ONLY_TITLE_RE = /\b(android|google\s*play|apk|aab|pixel)\b/i;
const APPLE_IOS_EXPLICIT_RE =
  /\b(macos|xcode|iphone|ipad|ios|app\s*store|apple\s+developer|testflight|ipa)\b|جهاز\s+Mac|نسخة\s+iPhone|هوية\s+Apple|حزمة\s+App\s*Store|لا\s+يوجد\s+Mac|يتطلب\s+Mac|بدون\s+Mac/i;
const APPLE_EXCLUSION_CLAUSE_RE =
  /keep\s+ios\s+paused|ios\s+paused|عائق\s+Apple\s+يخص|استبعد\s+عائق\s+Apple|dismiss(?:ed|ing)?\s+(?:only\s+)?(?:the\s+)?(?:misplaced\s+)?apple\s+blocker|يخص\s+العمل\s+Android\s+فقط/gi;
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
    input.task.blockedKind === "morning_quarantine" ||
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

  // When the Critic explicitly passed without any hard failure in its summary,
  // downstream release HOLD disclaimers in historical notes/caveats must NOT block this task.
  if (verdict === "pass") {
    return { isHold: false, reason: "" };
  }

  const hasHardFailureInNotes = HARD_FAILURE_RE.test(allNotes);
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
  /\b(billing|charge|invoice|paid\s+plan|credit\s+card|payment|subscription|paid\s+api)\b|\d+\s*(?:رصيد|credits?)|فوترة\s+حقيقية|دفع\s+مالي|اشتراك\s+مدفوع|شراء\s+خطة|رسوم\s+مدفوعة/i;

const STAGING_OR_PREVIEW_RE =
  /\b(staging|preview|dev(?:elopment)?|qa|sandbox|canary|test[- ]env(?:ironment)?|local\s+deploy|localhost|127\.0\.0\.1)\b|بيئة\s+(?:تجريبية|اختبار|تطوير|معاينة)|نشر\s+(?:تجريبي|معاينة|محلي|داخلي)|خادم\s+(?:تجريبي|محلي|اختبار)/i;

const EXPLICIT_PRODUCTION_RELEASE_RE =
  /\b(deploy\s+prod(?:uction)?|production\s+release|publish\s+to\s+(?:play|app\s*store|prod)|store\s+submission|live\s+public|public\s+release|drop\s+table|delete\s+prod|open\s+ssh|firewall)\b|نشر\s+(?:حي|إنتاجي|عام)|إرسال\s+النسخ\s+المعتمدة|رفع\s+للمتجر|إطلاق\s+للجمهور|خادم\s+حي/i;

const LIVE_PUBLIC_RELEASE_RE = EXPLICIT_PRODUCTION_RELEASE_RE;

/**
 * Returns true when text refers to a staging/preview/dev/sandbox/QA/local deploy
 * and does NOT simultaneously target live production, store release, or public launch.
 */
export function isStagingOrPreviewDeploy(text: string): boolean {
  const value = (text ?? "").trim();
  if (!value) return false;
  return (
    STAGING_OR_PREVIEW_RE.test(value) &&
    !EXPLICIT_PRODUCTION_RELEASE_RE.test(value)
  );
}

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
      !/نشر\s+حي|إرسال\s+النسخ|open\s+ssh|فوترة\s+حقيقية/i.test(title));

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

  const isStagingOnly = isStagingOrPreviewDeploy(body);

  if (LIVE_PUBLIC_RELEASE_RE.test(body) && !isExcludedInternal && !isStagingOnly) {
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
    /\bhq_[a-z0-9_]+\b/gi,
    /Executive GM did not resolve within\s+\d+m\.?/gi,
    /\b\d{1,2}:\d{2}Z\b/gi,
    /\b(?:esc|task|sub|ev|dec|ms|seat)_[a-z0-9_]+\b/gi,
    /\b[0-9a-f]{7,40}\b/gi,
    /\.gm\/[^\s،,.;)]+/gi,
    /symlinks\/[a-z0-9_.-]+/gi,
    /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|apk|aab|dll)/gi,
    /\b[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|dll)\b/gi,
    /\.\s*\}\.?|\.(?:md|json|log)\.\}\.?/gi,
    /\bmanifest\/REPORT\b|\bREPORT\b/g,
    /\b(?:[a-z]+[A-Z][A-Za-z0-9]+|core\.autocrlf=true|Windows junction|cap:sync:ios|TAP|DTO|ENOENT|xcrun|DEX|JVM|BOM|FCM|SHA-256|SwiftPM|Capacitor|EPERM)\b/g,
    /\b\d+\/\d+\s*(?:حالات|بند)?\s*(?:في\s+)?[a-z]+[A-Z][A-Za-z0-9]+/g,
  ];

  let hadJargon = false;
  for (const re of jargonPatterns) {
    if (re.test(text)) hadJargon = true;
    re.lastIndex = 0;
  }

  if (!hadJargon) {
    const plain = original.length > 280 ? `${original.slice(0, 277).trim()}...` : original;
    return { plain, hadJargon: false };
  }

  if (/XcodeBuildMCP|spawn\s+xcrun\s+ENOENT/i.test(text)) {
    const creditMatch = text.match(/(\d+)\s*(?:رصيد|credits?)/i);
    const costMention = creditMatch
      ? ar
        ? ` (خيار Cloudroom Mac السحابي مكلّف: ${creditMatch[1]} رصيد/دقيقة)`
        : ` (Cloudroom Mac costs ${creditMatch[1]} credits/min)`
      : "";
    return {
      plain: ar
        ? `لا يوجد جهاز Mac متصل حالياً لتوقيع وبناء نسخة iPhone؛ يُرجى تحديد مسار جهاز Mac أو فريق مخوّل أو تأجيل نسخة iPhone مؤقتاً.${costMention}`
        : `No Mac is currently connected to build and sign the iPhone app. Choose a Mac/team option or defer iOS for now.${costMention}`,
      hadJargon: true,
    };
  }

  const execTimeoutMatch = text.match(/Executive GM did not resolve within\s+(\d+)m\.?/i);
  if (execTimeoutMatch) {
    const mins = execTimeoutMatch[1] ?? "6";
    const replacement = ar
      ? `تعذّر على المدير التنفيذي حسم النقطة تلقائياً خلال ${mins} دقيقة فحوّلها لقرارك.`
      : `Executive GM could not resolve this automatically within ${mins}m and escalated it for your call.`;
    text = text.replace(/\.?\s*Executive GM did not resolve within\s+\d+m\.?/gi, replacement);
    if (text.trim() === replacement) {
      return { plain: replacement, hadJargon: true };
    }
  }

  text = text
    .replace(/\bhq_[a-z0-9_]+\b/gi, "")
    .replace(/\b(?:esc|task|sub|ev|dec|ms|seat)_[a-z0-9_]+\b/gi, "")
    .replace(/\.gm\/[^\s،,.;)]+/gi, "")
    .replace(/symlinks\/capacitor-ios/gi, "")
    .replace(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|apk|aab|dll)/gi, "")
    .replace(/\b[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|dll)\b/gi, "")
    .replace(/\.\s*\}\.?|\.(?:md|json|log)\.\}\.?/gi, "")
    .replace(/\b\d{1,2}:\d{2}Z\b/gi, "")
    .replace(/\bmanifest\/REPORT\b|\bREPORT\b/g, "")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "")
    .replace(/XcodeBuildMCP|spawn\s+xcrun\s+ENOENT|core\.autocrlf=true|Windows junction|cap:sync:ios/gi, "")
    .replace(/\b(?:TAP|ENOENT|xcrun|DEX|JVM|BOM|SHA-256|SwiftPM|Capacitor|EPERM|FCM)\b/gi, "")
    .replace(/\b[a-z]+[A-Z][A-Za-z0-9]+\b/g, "")
    .replace(/(?:دليل|بصمة|متابعة|المرجع|في|عند|بلا)\s*[:.,؛)]?\s*(?=[.،,)]|$)/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.،,؛:])/g, "$1")
    .replace(/\.{2,}/g, ".")
    .replace(/^[\s.،,؛:}-]+|[\s.،,؛:{-]+$/g, "")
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

export type ExecutiveReviewResolution =
  | { action: "auto_approve"; reason: string }
  | { action: "auto_defer_dependency"; reason: string }
  | {
      action: "auto_escalate_human";
      plainSummary: string;
      whyHumanNeeded: string;
      choices: string[];
    }
  | { action: "re_prompt_gm"; reason: string; canAutoRevise: boolean };

const VERIFIED_PASS_RE =
  /اجتازت المراجعة والاختبارات|يمكن تمرير المهمة|all tests pass|verified cleanly|دون فحوص فاشلة/i;
const OPEN_SOFTWARE_BUG_RE =
  /عيوب\s+Android\s+مفتوحة|فقدان الكتابة|تجاوز إداري|فشل\s+O\b|فشل\s+\d|دون دليل خادمي|اختبارات حرجة غير مكتملة|failing tests|open\s+bugs?|race condition/i;
const PHYSICAL_HUMAN_BLOCKER_RE =
  /لا يوجد\s+Mac|يتطلب\s+Mac|بدون\s+Mac|Xcode\s*\d*\+?\s*(?:مقوض|مفقود|غير متاح)|هوية\s+Apple|عتادًا?\s+فعلي|الأدلة الحية للمرشح الحالي مفقودة|أجهزة\s+فعلية|هاتفين\s+و?Android\s+TV|no\s+authorized\s+mac|requires?\s+(?:a\s+)?mac|physical\s+(?:iphone|device|android\s+tv)|apple\s+developer\s+(?:team|account|signing)|release\s+keystore/i;
const DEPENDENCY_WAIT_RE =
  /بعد\s+[A-Z]\d+(?:\.\d+)?(?:-LIVE)?|لا توجد حزم معتمدة|لم يحدث نشر|اختبار Oracle الإنتاجي محجوب|الأدلة الفعلية مفقودة|بعد اكتمال الجولة|بانتظار اكتمال|pending\s+prerequisites|blocked\s+on\s+dep|waiting\s+(?:for|on)\s+(?:build|deploy|release)/i;
const READY_FOR_RELEASE_RE =
  /ready to submit|جاهزة للإرسال|جاهزة للنشر|جاهز للإطلاق|ready for live|ready to release/i;

/**
 * Pure classification for tasks sitting in `gm_review` or `executive_review`.
 * Strictly enforces AI-first autonomous resolution while escalating only true
 * human-only blockers (physical Mac/devices/signing keys or ready exclusive owner gates).
 */
export function classifyExecutiveReviewResolution(input: {
  task: {
    id: string;
    projectId: string;
    title: string;
    targetOutcome?: string;
    description?: string;
    riskLevel: string;
    stage: string;
    reviewLane: string;
    criticVerdict: string;
    criticSummary: string;
    ownerKind: string;
  };
  project: {
    autonomyMode: string;
    autoApproveMaxRisk?: string;
    pausedByOwner?: boolean;
  } | null;
  evidenceSummaries: readonly string[];
  caveats: readonly string[];
  siblingTasks?: readonly { id: string; stage: string; title: string }[];
  ar?: boolean;
}): ExecutiveReviewResolution {
  const ar = input.ar !== false;
  const { task, project } = input;
  const gate = classifyOwnerBusinessGate({
    title: task.title,
    targetOutcome: task.targetOutcome,
    description: task.description,
    riskLevel: task.riskLevel,
    ownerKind: task.ownerKind,
    ar,
  });
  const holdInfo = detectHoldOrIncompleteEvidence({
    title: task.title,
    criticSummary: task.criticSummary,
    criticVerdict: task.criticVerdict,
    evidenceSummaries: input.evidenceSummaries,
    caveats: input.caveats,
    ar,
  });
  const allText = [
    task.title,
    task.criticSummary,
    ...input.evidenceSummaries,
    ...input.caveats,
  ]
    .filter(Boolean)
    .join("\n");
  const hasOpenBugs = OPEN_SOFTWARE_BUG_RE.test(allText);
  const hasPhysicalBlocker = PHYSICAL_HUMAN_BLOCKER_RE.test(allText);
  const hasDependencyWait = DEPENDENCY_WAIT_RE.test(allText);
  const isReadyRelease = READY_FOR_RELEASE_RE.test(allText) && !holdInfo.isHold;

  // 1. Auto-approve verified internal tasks in full_autonomous projects.
  //    Wait/dependency phrases inside historical *evidence* items must not override a final Critic pass!
  const criticPassedCleanly =
    task.criticVerdict === "pass" && !HARD_FAILURE_RE.test(task.criticSummary);
  const hasLatestOpenBugs = OPEN_SOFTWARE_BUG_RE.test(task.criticSummary);
  const hasLatestPhysical = PHYSICAL_HUMAN_BLOCKER_RE.test(task.criticSummary);
  if (
    project &&
    !project.pausedByOwner &&
    project.autonomyMode === "full_autonomous" &&
    !gate.requiresOwner &&
    (!holdInfo.isHold || criticPassedCleanly) &&
    ((criticPassedCleanly && !hasLatestOpenBugs && !hasLatestPhysical) ||
      (task.riskLevel !== "critical" &&
        task.riskLevel === "low" &&
        VERIFIED_PASS_RE.test(task.criticSummary) &&
        !hasLatestOpenBugs))
  ) {
    return {
      action: "auto_approve",
      reason:
        humanizeTechnicalText(task.criticSummary, ar).plain ||
        (ar
          ? "اجتازت المهمة التحقق المستقل دون أخطاء واعتُمدت تلقائياً."
          : "Passed independent verification with zero failures and auto-approved."),
    };
  }

  // Evaluate dependency / hardware / open-bug classification against the latest critic summary
  // plus *latest* evidence only (historical rounds may mention superseded failures).
  const latestText = [
    task.title,
    task.criticSummary,
    ...(input.evidenceSummaries.slice(-2)),
    ...(input.caveats.slice(-2)),
  ]
    .filter(Boolean)
    .join("\n");
  const hasLatestDependency = DEPENDENCY_WAIT_RE.test(latestText) && !hasLatestOpenBugs;

  // 2. Auto-defer dependency waits silently so they don't clog review queues.
  //    Never swallow a task whose critic summary itself states a physical Mac/hardware blocker!
  const hasOpenSiblings = input.siblingTasks
    ? input.siblingTasks.some((s) => s.id !== task.id && s.stage !== "done")
    : true;
  if (
    (DEPENDENCY_WAIT_RE.test(task.criticSummary) || (hasLatestDependency && !hasLatestPhysical)) &&
    !hasLatestOpenBugs &&
    !isReadyRelease &&
    hasOpenSiblings
  ) {
    const cleaned = humanizeTechnicalText(task.criticSummary, ar).plain;
    return {
      action: "auto_defer_dependency",
      reason:
        cleaned ||
        (ar
          ? "مؤجلة تلقائياً بانتظار اكتمال المهام أو الحزم السابقة المعتمدة."
          : "Automatically deferred pending prerequisite tasks or signed builds."),
    };
  }

  // 3a. Physical hardware / Mac / devices / signing-only blocker with zero open local bugs.
  const sanitizedLatestForPlatform = latestText.replace(
    APPLE_EXCLUSION_CLAUSE_RE,
    " ",
  );
  if (
    (hasLatestPhysical ||
      (hasPhysicalBlocker &&
        !hasOpenBugs &&
        PHYSICAL_HUMAN_BLOCKER_RE.test(sanitizedLatestForPlatform))) &&
    !hasLatestOpenBugs
  ) {
    const titleIsAndroidOnly =
      ANDROID_ONLY_TITLE_RE.test(task.title) &&
      !APPLE_IOS_EXPLICIT_RE.test(task.title);
    const isMacIos =
      !titleIsAndroidOnly &&
      APPLE_IOS_EXPLICIT_RE.test(sanitizedLatestForPlatform);
    if (isMacIos) {
      return {
        action: "auto_escalate_human",
        plainSummary: ar
          ? "اكتملت الفحوص المحلية بنجاح، لكن توقيع وأرشفة وتشغيل نسخة iPhone يحتاج جهاز Mac مفوّضاً وهوية Apple وجهاز iPhone فعلي."
          : "Local checks passed, but signing, archiving, and running the iPhone build requires an authorized Mac, Apple Developer identity, and physical iPhone.",
        whyHumanNeeded: ar
          ? "لا يستطيع الذكاء الاصطناعي توفير جهاز Mac أو شهادة Apple أو هاتف iPhone فعلي."
          : "AI cannot supply a physical Mac, Apple signing identity, or physical iPhone.",
        choices: ar
          ? [
              "ربط جهاز Mac وهوية Apple وiPhone لاستكمال الأرشفة والتوقيع",
              "تأجيل حزمة iPhone مؤقتاً ومتابعة إطلاق الويب وAndroid أولاً",
              "إعداد خط بناء سحابي CI بعد توفير شهادة التوقيع",
            ]
          : [
              "Connect an authorized Mac, Apple account, and iPhone to finish signing",
              "Defer iPhone packaging for now and ship Web & Android first",
              "Set up a macOS CI build pipeline once signing certificates are provided",
            ],
      };
    }
    return {
      action: "auto_escalate_human",
      plainSummary: ar
        ? "اكتملت الفحوص المحلية، لكن التحقق النهائي يتطلب تشغيل النسخة على الأجهزة الفعلية وتأكيد النتيجة."
        : "Local checks passed, but final verification requires running the build on physical devices and confirming results.",
      whyHumanNeeded: ar
        ? "لا يستطيع الذكاء الاصطناعي تشغيل التطبيق على أجهزة فعلية غير متصلة."
        : "AI cannot test on physical devices that are not connected.",
      choices: ar
        ? [
            "تشغيل الحزمة على الأجهزة الفعلية وتأكيد النتيجة",
            "تفويض شخص آخر لتنفيذ جولة الأجهزة الفعلية",
            "تأجيل الإطلاق العام لحين توفر الأجهزة",
          ]
        : [
            "Run the build on physical devices and confirm the result",
            "Delegate the physical device verification round to a teammate",
            "Defer public release until devices are available",
          ],
    };
  }

  // 3b. Ready exclusive owner business gate (no HOLD).
  if (gate.requiresOwner && !holdInfo.isHold) {
    return {
      action: "auto_escalate_human",
      plainSummary:
        humanizeTechnicalText(task.criticSummary || task.title, ar).plain ||
        task.title,
      whyHumanNeeded: gate.reason,
      choices: ar
        ? [
            "اعتماد التنفيذ/الإطلاق الآن",
            "طلب مراجعة إضافية قبل الاعتماد",
            "تأجيل الإطلاق مؤقتاً",
          ]
        : [
            "Approve execution / release now",
            "Request an extra review before approval",
            "Defer release for now",
          ],
    };
  }

  // 4. Everything else (open local bugs, HOLD failures, missing server tests) stays with GM / agents.
  return {
    action: "re_prompt_gm",
    reason: holdInfo.isHold
      ? holdInfo.reason
      : humanizeTechnicalText(task.criticSummary, ar).plain ||
        (ar
          ? "مهمة تقنية بانتظار حسم GM أو إرجاعها للوكلاء لإصلاح العيوب."
          : "Technical task awaiting GM resolution or revision by agents."),
    canAutoRevise: !gate.requiresOwner && !hasPhysicalBlocker,
  };
}

export type AutonomousDeadlockKind =
  | "none"
  | "paused_without_owner"
  | "auto_advance_disabled"
  | "backlog_stalled"
  | "dependency_deadlock";

export type AutonomousDeadlockStatus = {
  deadlocked: boolean;
  kind: AutonomousDeadlockKind;
  unfinishedCount: number;
  backlogAgentIds: string[];
  dependencyHoldIds: string[];
  reason: string;
};

/**
 * Pure check for silent starvation / deadlocks in autonomous projects:
 * active, unpaused `autopilot_gated` / `full_autonomous` projects that still have
 * unfinished tasks yet zero running tasks, zero reviews, zero open escalations,
 * zero open blocking requirements decisions, and zero open human-owned tasks/subtasks.
 */
export function detectAutonomousProjectDeadlock(input: {
  project:
    | {
        projectId: string;
        status: string;
        autonomyMode: string;
        autoAdvancePipeline: boolean;
        pausedByOwner: boolean;
      }
    | null
    | undefined;
  tasks: readonly {
    id: string;
    projectId: string;
    stage: string;
    ownerKind: string;
    lastError: string | null;
    blockedKind?: BlockedKind;
  }[];
  escalations: readonly { projectId: string; level: string }[];
  decisions: readonly {
    projectId: string | null;
    status: string;
    blocking: boolean;
    category: string;
  }[];
  subtasks: readonly { taskId: string; ownerKind: string; status: string }[];
  ar?: boolean;
}): AutonomousDeadlockStatus {
  const ar = input.ar !== false;
  const empty: AutonomousDeadlockStatus = {
    deadlocked: false,
    kind: "none",
    unfinishedCount: 0,
    backlogAgentIds: [],
    dependencyHoldIds: [],
    reason: "",
  };
  const project = input.project;
  if (
    !project ||
    project.pausedByOwner ||
    (project.autonomyMode !== "autopilot_gated" &&
      project.autonomyMode !== "full_autonomous")
  ) {
    return empty;
  }

  const pid = project.projectId;
  const unfinished = input.tasks.filter(
    (t) => t.projectId === pid && t.stage !== "done",
  );
  if (project.status === "paused") {
    if (project.autonomyMode !== "full_autonomous" || unfinished.length === 0) {
      return empty;
    }
    const backlogAgentIds = unfinished
      .filter((t) => t.stage === "backlog" && t.ownerKind === "agent")
      .map((t) => t.id);
    const dependencyHoldIds = unfinished
      .filter(
        (t) =>
          t.stage === "blocked" &&
          t.ownerKind === "agent" &&
          classifyBlockedTaskHandling({
            task: t,
            project,
            subtasks: input.subtasks,
          }) === "gm_waiting_hold",
      )
      .map((t) => t.id);
    return {
      deadlocked: true,
      kind: "paused_without_owner",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds,
      reason: ar
        ? "المشروع في حالة paused رغم عدم إيقافه من المالك وفي وضع الاستقلالية الكاملة."
        : "Project is paused without owner pause while in full autonomous mode.",
    };
  }
  if (project.status !== "active") {
    return empty;
  }
  if (unfinished.length === 0) return empty;

  const unfinishedIds = new Set(unfinished.map((t) => t.id));
  const hasDoing = unfinished.some((t) => t.stage === "doing");
  const hasReview = unfinished.some((t) => t.stage === "review");
  const hasOpenEsc = input.escalations.some(
    (e) => e.projectId === pid && e.level !== "resolved",
  );
  const hasOpenBlockingDec = input.decisions.some(
    (d) =>
      d.projectId === pid &&
      d.status === "open" &&
      d.blocking &&
      d.category === "requirements",
  );
  const hasOpenHumanTask = unfinished.some((t) => t.ownerKind === "human");
  const hasOpenHumanSubtask = input.subtasks.some(
    (s) =>
      unfinishedIds.has(s.taskId) &&
      s.ownerKind === "human" &&
      s.status !== "done",
  );

  if (
    hasDoing ||
    hasReview ||
    hasOpenEsc ||
    hasOpenBlockingDec ||
    hasOpenHumanTask ||
    hasOpenHumanSubtask
  ) {
    return {
      deadlocked: false,
      kind: "none",
      unfinishedCount: unfinished.length,
      backlogAgentIds: [],
      dependencyHoldIds: [],
      reason: "",
    };
  }

  const backlogAgentIds = unfinished
    .filter((t) => t.stage === "backlog" && t.ownerKind === "agent")
    .map((t) => t.id);
  const dependencyHoldIds = unfinished
    .filter(
      (t) =>
        t.stage === "blocked" &&
        t.ownerKind === "agent" &&
        classifyBlockedTaskHandling({
          task: t,
          project,
          subtasks: input.subtasks,
        }) === "gm_waiting_hold",
    )
    .map((t) => t.id);

  if (
    !project.autoAdvancePipeline &&
    (backlogAgentIds.length > 0 || dependencyHoldIds.length > 0)
  ) {
    return {
      deadlocked: true,
      kind: "auto_advance_disabled",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds,
      reason: ar
        ? "تم إيقاف التقدّم التلقائي للمراحل مع وجود مهام متبقية دون عمل جارٍ."
        : "Pipeline auto-advance is disabled while unfinished tasks have no active work.",
    };
  }

  if (backlogAgentIds.length > 0) {
    return {
      deadlocked: true,
      kind: "backlog_stalled",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds,
      reason: ar
        ? `توقفت ${backlogAgentIds.length} مهمة في الانتظار دون تشغيل فعلي.`
        : `${backlogAgentIds.length} queued task(s) are stalled with no active work.`,
    };
  }

  if (dependencyHoldIds.length > 0) {
    return {
      deadlocked: true,
      kind: "dependency_deadlock",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds,
      reason: ar
        ? `جميع المهام المتبقية (${dependencyHoldIds.length}) في حالة انتظار تبعيات دون أي مهمة نشطة تفكّها.`
        : `All ${dependencyHoldIds.length} remaining task(s) are parked on dependencies with zero active work to unblock them.`,
    };
  }

  return {
    deadlocked: false,
    kind: "none",
    unfinishedCount: unfinished.length,
    backlogAgentIds: [],
    dependencyHoldIds: [],
    reason: "",
  };
}
