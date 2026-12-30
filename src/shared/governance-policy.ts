/**
 * Pure, zero-zod Executive Governance & Zero-Blame Shield policy.
 * Safe for both browser bundles and server modules.
 */
import type { OwnerAnswerIntent } from "./owner-answer-intent";
import { findOwnerGate } from "./owner-gates";
import { arabic } from "./arabic";

export { isStagingOrPreviewDeploy } from "./owner-gates";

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

/** The project waits for its daily budget, not for the owner: this pause ends by itself. */
export function isBudgetPause(
  project: { pausedByOwner?: boolean; pauseReason?: string } | null | undefined,
): boolean {
  return project?.pausedByOwner === true && project.pauseReason === "budget";
}

/** The owner stopped this task or put it on hold himself: only his own action lets it go on. */
export function isHeldByOwner(task: { stage: string; blockedKind?: BlockedKind }): boolean {
  return task.stage === "blocked" && task.blockedKind === "owner_hold";
}

/** True for a task somebody put aside on purpose. It goes on only when that is lifted. */
export function isParkedTask(task: { stage: string; blockedKind?: BlockedKind }): boolean {
  return (
    task.stage === "blocked" &&
    (task.blockedKind === "owner_hold" ||
      task.blockedKind === "gm_dependency_hold" ||
      task.blockedKind === "morning_quarantine")
  );
}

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
 * - `owner_manual`: `supervised`, paused until the owner resumes it, or `human`-owned task (shows Restart button).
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
  project: { autonomyMode?: string; pausedByOwner?: boolean; pauseReason?: string } | null | undefined;
  subtasks: readonly { taskId: string; status: string }[];
}): BlockedHandlingMode {
  const mode = input.project?.autonomyMode ?? "supervised";
  const isAutonomous =
    (mode === "autopilot_gated" || mode === "full_autonomous") &&
    (!input.project?.pausedByOwner || isBudgetPause(input.project));
  if (
    !isAutonomous ||
    input.task.ownerKind === "human" ||
    input.task.blockedKind === "owner_hold"
  ) {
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
  none: arabic`عمل الفريق`,
  financial_spend: arabic`صرف مال`,
  live_public_release: arabic`نشر للناس`,
  physical_hardware_or_keys: arabic`أجهزة ومفاتيح`,
  legal_or_policy: arabic`أمر قانوني`,
  final_launch_signoff: arabic`إطلاق المشروع`,
};

export const OWNER_GATE_LABELS_EN: Record<OwnerGateCategory, string> = {
  none: "The team's own work",
  financial_spend: "Spending money",
  live_public_release: "Publishing to people",
  physical_hardware_or_keys: "Devices and keys",
  legal_or_policy: "A legal matter",
  final_launch_signoff: "Launching the project",
};

const HARD_FAILURE_RE =
  /لا يمكن اعتماد|لا يمكن تمرير|الأدلة متعارضة|غائبة|فشل\s+[1-9]|فشل\s+(?:Android|iOS|بناء|اختبار|التحقق|الدمج|الحذف)|أخفقت|لا توجد حزمة|لا يوجد أرشيف|غير مكتمل|غير جاهز|missing evidence|cannot approve|failed\s+[1-9]|(?<!\b(?:no|0|zero|without)\s)failing tests/i;

const HOLD_MARKER_RE =
  /\bHOLD\b|التحقق المستقل مطلوب|معلّق حتى|متوقفة حتى|بانتظار دمج|بانتظار تأكيد المالك/i;

/** What keeps finished work from being approved, wherever a report says it. */
export const HOLDS_APPROVAL_RE = new RegExp(`${HARD_FAILURE_RE.source}|${HOLD_MARKER_RE.source}`, "i");

/**
 * Detects whether a task's review package still represents a HOLD, failed check,
 * conflicting evidence, or missing deliverable — so it must NEVER be presented
 * to a non-technical owner as a ready "Approve" button.
 *
 * Benign local-only notes such as "HOLD stays in force without a deploy" on a task whose Critic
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
        ? arabic`وجد الفحص خطأ أو شيئاً ناقصاً، فلا يُعتمد هذا العمل بعد.`
        : "The check found a mistake or something missing, so this work cannot be approved yet.",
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
        ? arabic`في تقرير هذا العمل خطأ أو شيء لم يكتمل، فلا يُعتمد بعد.`
        : "The report on this work names a mistake or something unfinished, so it cannot be approved yet.",
    };
  }

  if (HOLD_MARKER_RE.test(allNotes)) {
    return {
      isHold: true,
      reason: ar
        ? arabic`ينتظر هذا العمل حتى يُفحص مرة أخرى.`
        : "This work waits until it has been checked again.",
    };
  }

  return { isHold: false, reason: "" };
}

const OWNER_GATE_REASONS: Record<Exclude<ConfirmedMatter, "none">, { ar: string; en: string }> = {
  approval: {
    ar: arabic`لا يقرّر هذا أحد غيرك.`,
    en: "Only you decide this.",
  },
  final_launch_signoff: {
    ar: arabic`هذا يطلق المشروع، ولا يحدث بلا موافقتك.`,
    en: "This launches the project. It does not happen without your yes.",
  },
  legal_or_policy: {
    ar: arabic`هذا أمر قانوني باسمك، ولا يوافق عليه أحد غيرك.`,
    en: "This is a legal matter in your name. Nobody else can agree to it.",
  },
  financial_spend: {
    ar: arabic`هذا يكلّف مالاً، ولا يُدفع شيء بلا موافقتك.`,
    en: "This costs money. Nothing is paid without your yes.",
  },
  live_public_release: {
    ar: arabic`هذا يغيّر ما يراه الناس أو يستخدمونه، ولا يحدث بلا موافقتك.`,
    en: "This changes what people see or use. It does not happen without your yes.",
  },
  physical_hardware_or_keys: {
    ar: arabic`هذا يحتاج جهازاً أو كلمة مرور أو مفتاحاً لا يملكه غيرك.`,
    en: "This needs a device, a password or a key that only you have.",
  },
};

/** What he confirms once more: one of his 5 decisions, or an approval that names none of them. */
export type ConfirmedMatter = OwnerGateCategory | "approval";

export function ownerGateReason(category: ConfirmedMatter, ar = true): string {
  return category === "none" ? "" : OWNER_GATE_REASONS[category][ar ? "ar" : "en"];
}

/** How earlier versions began these sentences. They still stand on cards that were asked then. */
const EARLIER_REASONS: Record<Exclude<OwnerGateCategory, "none">, RegExp> = {
  final_launch_signoff: /^(?:يتطلب قرارك النهائي لإطلاق|Requires your final sign-off)/,
  legal_or_policy: /^(?:يتطلب قراراً قانونياً أو موافقة ترخيص|Requires a legal or licensing decision)/,
  financial_spend: /^(?:يتضمن تكلفة مالية أو اشتراكاً|Involves financial spend)/,
  live_public_release: /^(?:يتضمن نشراً حياً أو إرسالاً|Involves a live release)/,
  physical_hardware_or_keys: /^(?:يحتاج جهازاً فعلياً أو مفتاح توقيع|Requires physical hardware, signing keys)/,
};

/** Which decision one of these sentences names. An obstacle that the board brought to him keeps nothing else about it. */
export function gateOfReason(text: string): OwnerGateCategory | undefined {
  const said = text.trim();
  return OWNER_GATE_CATEGORIES.find(
    (c) => c !== "none" && ([true, false].some((ar) => ownerGateReason(c, ar) === said) || EARLIER_REASONS[c].test(said)),
  );
}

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
  const title = input.title ?? "";
  // Work that is called "Launch the website" does that, although the same words in a report may only tell of it.
  const [category = "none"] = [
    findOwnerGate(`${title}\n${input.targetOutcome ?? ""}`),
    findOwnerGate(title, "name"),
    findOwnerGate(input.description ?? "", "instructions"),
  ].filter((found) => found !== "none");
  return { requiresOwner: category !== "none", category, reason: ownerGateReason(category, input.ar !== false) };
}

/** The team's own number before a title ("S4.14b · ", "T3.1-LIVE: ") tells the owner nothing. */
export function plainTitle(title: string): string {
  const plain = title
    .replace(/^\s*[A-Za-z]{1,4}-?\d+(?:[.-]\d+)*[A-Za-z]?(?:-[A-Z]{2,})?\s*[·:|–—-]\s*/u, "")
    // The team marks work for him with this word. He knows who he is.
    .replace(/^\s*(?:المالك|Owner)\s*:\s*/iu, "")
    // Nor does the id of a saved version, wherever it stands.
    .replace(/[ \t]*[([]?(?<![\p{L}\p{N}])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}(?![\p{L}\p{N}])[)\]]?/gu, "")
    .trim();
  return plain || title.trim();
}

/** What the owner reads as the name of a task. */
export const taskName = (task: { title: string; ownerTitle?: string }): string => task.ownerTitle || plainTitle(task.title);

/** A name from the code, such as "trapServices". Products are written like that too: "iPhone", "macOS". */
const CODE_NAME = /\b(?!(?:i(?:Phones?|Pads?|PadOS|Pods?|Macs?|OS|Cloud|Message|Tunes)|(?:mac|watch|tv|vision)OS|eBay|eSIMs?)\b)[a-z]+[A-Z][A-Za-z0-9]+\b/g;
/** A number alone is none: it may be an amount or a phone number. */
const CHECKSUM = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi;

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
    CHECKSUM,
    CODE_NAME,
    /\.gm\/[^\s،,.;)]+/gi,
    /symlinks\/[a-z0-9_.-]+/gi,
    /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|apk|aab|dll)/gi,
    /\b[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|log|diff|patch|dll)\b/gi,
    /\.\s*\}\.?|\.(?:md|json|log)\.\}\.?/gi,
    /\bmanifest\/REPORT\b|\bREPORT\b/g,
    /\b(?:core\.autocrlf=true|Windows junction|cap:sync:ios|TAP|DTO|ENOENT|xcrun|DEX|JVM|BOM|FCM|SHA-256|SwiftPM|Capacitor|EPERM)\b/g,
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
        ? arabic` الرصيد المذكور لجهاز Mac عبر الإنترنت: ${creditMatch[1]}.`
        : ` Credits named for a Mac over the internet: ${creditMatch[1]}.`
      : "";
    return {
      plain: ar
        ? arabic`لا يوجد جهاز Mac متصل لإكمال نسخة iPhone. اختر جهاز Mac لها، أو أجّلها الآن.${costMention}`
        : `No Mac is connected to finish the iPhone version. Choose a Mac for it, or leave it for later.${costMention}`,
      hadJargon: true,
    };
  }

  const unsettled = ar
    ? arabic`لم يستطع المدير حسم هذا وحده، فصار القرار لك.`
    : "The manager could not settle this alone, so it is yours to decide.";
  text = text.replace(/\.?\s*Executive GM did not resolve within\s+\d+m\.?/gi, (_all, at: number) => (at > 0 ? `. ${unsettled}` : unsettled));
  if (text.trim() === unsettled) return { plain: unsettled, hadJargon: true };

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
    .replace(CHECKSUM, "")
    .replace(/XcodeBuildMCP|spawn\s+xcrun\s+ENOENT|core\.autocrlf=true|Windows junction|cap:sync:ios/gi, "")
    .replace(/\b(?:TAP|ENOENT|xcrun|DEX|JVM|BOM|SHA-256|SwiftPM|Capacitor|EPERM|FCM)\b/gi, "")
    .replace(CODE_NAME, "")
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
        ? arabic`هذه تفاصيل تقنية، وتجدها كاملة تحت «التفاصيل التقنية».`
        : "These are technical details. You find all of them under “Technical details”.",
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
      /** A physical device somebody has to handle, or one of the owner's business gates. */
      about: "device" | "gate";
      plainSummary: string;
      whyHumanNeeded: string;
      choices: string[];
      /** What each choice does with the task, in the order of `choices`. */
      choiceIntents: OwnerAnswerIntent[];
    }
  | { action: "re_prompt_gm"; reason: string; canAutoRevise: boolean };

const VERIFIED_PASS_RE =
  /اجتازت المراجعة والاختبارات|يمكن تمرير المهمة|all tests pass|verified cleanly|دون فحوص فاشلة/i;
const OPEN_SOFTWARE_BUG_RE =
  /عيوب\s+Android\s+مفتوحة|فقدان الكتابة|تجاوز إداري|فشل\s+O\b|فشل\s+\d|دون دليل خادمي|اختبارات حرجة غير مكتملة|failing tests|open\s+bugs?|race condition/i;
const PHYSICAL_HUMAN_BLOCKER_RE =
  /لا يوجد\s+Mac|يتطلب\s+Mac|بدون\s+Mac|Xcode\s*\d*\+?\s*(?:مقوض|مفقود|غير متاح)|هوية\s+Apple|عتادًا?\s+فعلي|الأدلة الحية للمرشح الحالي مفقودة|أجهزة\s+فعلية|هاتفين\s+و?Android\s+TV|no\s+authorized\s+mac|requires?\s+(?:a\s+)?mac|physical\s+(?:iphone|device|android\s+tv)|apple\s+developer\s+(?:team|account|signing)|\b(?:missing|lost|no|not|cannot|can.t|unable|without|need\w*|waits?|waiting)\b[^.\n]{0,40}release\s+keystore|release\s+keystore[^.\n]{0,40}\b(?:missing|lost|not|gone|unavailable|damaged|leaked|stolen|needed|required|password)\b/i;
const DEPENDENCY_WAIT_RE =
  /بعد\s+[A-Z]\d+(?:\.\d+)?(?:-LIVE)?|لا توجد حزم معتمدة|لم يحدث نشر|اختبار Oracle الإنتاجي محجوب|الأدلة الفعلية مفقودة|بعد اكتمال الجولة|بانتظار اكتمال|pending\s+prerequisites|blocked\s+on\s+dep|waiting\s+(?:for|on)\s+(?:build|deploy|release)/i;
const READY_FOR_RELEASE_RE =
  /ready to submit|جاهزة للإرسال|جاهزة للنشر|جاهز للإطلاق|ready for live|ready to release/i;

/**
 * Pure classification for tasks sitting in `gm_review` or `executive_review`.
 * Strictly enforces AI-first autonomous resolution while escalating only true
 * human-only blockers (physical Mac/devices, a missing signing key or ready exclusive owner gates).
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
          ? arabic`لم يجد الفحص خطأ، فاعتُمد العمل تلقائياً.`
          : "The check found no mistake, so the work was approved automatically."),
    };
  }

  // Evaluate dependency / hardware / open-bug classification against the latest critic summary
  // plus the *latest* evidence only, which comes first (older reports may mention superseded failures).
  const latestText = [
    task.title,
    task.criticSummary,
    ...input.evidenceSummaries.slice(0, 2),
    ...input.caveats.slice(0, 2),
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
          ? arabic`ينتظر هذا العمل حتى يكتمل عمل قبله.`
          : "This work waits until other work before it is finished."),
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
        about: "device",
        plainSummary: ar
          ? arabic`نجح كل ما يمكن تجربته هنا. لإكمال نسخة iPhone يحتاج الفريق جهاز Mac وحساب Apple للمطورين وهاتف iPhone.`
          : "Everything that can be tried here works. To finish the iPhone version, the team needs a Mac, an Apple developer account and an iPhone.",
        whyHumanNeeded: ar
          ? arabic`ليس لدى الفريق جهاز Mac ولا حساب Apple للمطورين ولا هاتف iPhone.`
          : "The team has no Mac, no Apple developer account and no iPhone.",
        choices: ar
          ? [
              arabic`سأوصل جهاز Mac وحساب Apple وهاتف iPhone`,
              arabic`أجّلوا نسخة iPhone وتابعوا الويب وAndroid أولاً`,
              arabic`استخدموا جهاز Mac عبر الإنترنت بعد أن أعطيكم حساب Apple`,
            ]
          : [
              "I will connect a Mac, an Apple account and an iPhone",
              "Leave the iPhone version for later and go on with the web and Android first",
              "Use a Mac over the internet once I have given you the Apple account",
            ],
        choiceIntents: ["recheck", "hold", "continue"],
      };
    }
    return {
      action: "auto_escalate_human",
      about: "device",
      plainSummary: ar
        ? arabic`نجح كل ما يمكن تجربته هنا، وبقيت تجربة التطبيق على جهاز حقيقي.`
        : "Everything that can be tried here works. What is left is to try the app on a real device.",
      whyHumanNeeded: ar
        ? arabic`لا يوجد جهاز حقيقي متصل يستطيع الفريق استخدامه.`
        : "No real device is connected that the team could use.",
      choices: ar
        ? [
            arabic`سأجرّبه على جهازي وأخبركم بالنتيجة`,
            arabic`سيجرّبه شخص آخر`,
            arabic`انتظروا حتى يتوفر جهاز`,
          ]
        : [
            "I will try it on my device and tell you the result",
            "Somebody else will try it",
            "Wait until there is a device",
          ],
      choiceIntents: ["recheck", "continue", "hold"],
    };
  }

  // 3b. Ready exclusive owner business gate (no HOLD).
  if (gate.requiresOwner && !holdInfo.isHold) {
    return {
      action: "auto_escalate_human",
      about: "gate",
      plainSummary:
        humanizeTechnicalText(task.criticSummary || task.title, ar).plain ||
        task.title,
      whyHumanNeeded: gate.reason,
      choices: ar
        ? [
            arabic`نعم، نفّذوه الآن`,
            arabic`افحصوه مرة أخرى أولاً`,
            arabic`ليس الآن`,
          ]
        : [
            "Yes, do it now",
            "Check it once more first",
            "Not now",
          ],
      choiceIntents: ["continue", "recheck", "hold"],
    };
  }

  // 4. Everything else (open local bugs, HOLD failures, missing server tests) stays with GM / agents.
  return {
    action: "re_prompt_gm",
    reason: holdInfo.isHold
      ? holdInfo.reason
      : humanizeTechnicalText(task.criticSummary, ar).plain ||
        (ar
          ? arabic`يقرّر المدير: يُعتمد هذا العمل أو يُصلَح أولاً.`
          : "The manager decides: approve this work, or have it fixed first."),
    canAutoRevise: !gate.requiresOwner && !hasPhysicalBlocker,
  };
}

export type AutonomousDeadlockKind =
  | "none"
  | "paused_without_owner"
  | "auto_advance_disabled"
  | "backlog_stalled"
  | "dependency_deadlock"
  /** The owner has been asked for something, and everything else stands still behind it. */
  | "waits_for_owner";

export type AutonomousDeadlockStatus = {
  deadlocked: boolean;
  kind: AutonomousDeadlockKind;
  unfinishedCount: number;
  backlogAgentIds: string[];
  dependencyHoldIds: string[];
};

/**
 * Pure check for silent starvation / deadlocks in autonomous projects:
 * active, unpaused `autopilot_gated` / `full_autonomous` projects that still have
 * unfinished tasks yet zero running tasks, zero reviews, zero obstacles with the managers
 * and zero open blocking requirements decisions. Something that waits for the owner is no
 * excuse: only his own part may wait for him, so queued work beside it counts as stalled.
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
    reviewLane?: string | null;
  }[];
  escalations: readonly { projectId: string; level: string }[];
  decisions: readonly {
    projectId: string | null;
    status: string;
    blocking: boolean;
    category: string;
  }[];
  subtasks: readonly { taskId: string; ownerKind: string; status: string }[];
}): AutonomousDeadlockStatus {
  const empty: AutonomousDeadlockStatus = {
    deadlocked: false,
    kind: "none",
    unfinishedCount: 0,
    backlogAgentIds: [],
    dependencyHoldIds: [],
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
    };
  }
  if (project.status !== "active") {
    return empty;
  }
  if (unfinished.length === 0) return empty;

  const unfinishedIds = new Set(unfinished.map((t) => t.id));
  const hasDoing = unfinished.some((t) => t.stage === "doing");
  const hasReview = unfinished.some((t) => t.stage === "review" && t.reviewLane !== "owner");
  const isWithManagers = input.escalations.some(
    (e) => e.projectId === pid && e.level !== "resolved" && e.level !== "human",
  );
  const ownerWasAsked =
    input.escalations.some((e) => e.projectId === pid && e.level === "human") ||
    unfinished.some((t) => t.stage === "review" && t.reviewLane === "owner");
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
    isWithManagers ||
    hasOpenBlockingDec
  ) {
    return {
      deadlocked: false,
      kind: "none",
      unfinishedCount: unfinished.length,
      backlogAgentIds: [],
      dependencyHoldIds: [],
    };
  }

  const backlogAgentIds = unfinished
    .filter((t) => t.stage === "backlog" && t.ownerKind === "agent")
    .map((t) => t.id);
  if (ownerWasAsked || hasOpenHumanTask || hasOpenHumanSubtask) {
    const deadlocked = backlogAgentIds.length > 0;
    return {
      deadlocked,
      kind: deadlocked ? "waits_for_owner" : "none",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds: [],
    };
  }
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
    };
  }

  if (backlogAgentIds.length > 0) {
    return {
      deadlocked: true,
      kind: "backlog_stalled",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds,
    };
  }

  if (dependencyHoldIds.length > 0) {
    return {
      deadlocked: true,
      kind: "dependency_deadlock",
      unfinishedCount: unfinished.length,
      backlogAgentIds,
      dependencyHoldIds,
    };
  }

  return {
    deadlocked: false,
    kind: "none",
    unfinishedCount: unfinished.length,
    backlogAgentIds: [],
    dependencyHoldIds: [],
  };
}
