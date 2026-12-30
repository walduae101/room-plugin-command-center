import { onlySignsApp } from "./owner-gates";
import { arabic } from "./arabic";
/**
 * Browser-safe Human-Only Policy evaluator for Cloudroom Executive Center.
 * Ensures AI agents never offload AI-doable work (CLI, uploads, backups, HTTP checks,
 * local builds/scripts, evidence docs) to the human owner. Only irreducible physical,
 * auth/2FA/CAPTCHA, legal/payment, or verified external console gates are permitted.
 */

export const HUMAN_ONLY_REASONS = [
  "physical_device_or_hardware",
  "personal_login_2fa_captcha",
  "payment_legal_or_owner_signoff",
  "missing_external_secret_or_permission",
] as const;

export type HumanOnlyReason = (typeof HUMAN_ONLY_REASONS)[number];

export const HUMAN_ONLY_REASON_LABELS_AR: Record<HumanOnlyReason, string> = {
  physical_device_or_hardware: arabic`جهاز بين يديك`,
  personal_login_2fa_captcha: arabic`تسجيل دخول بحسابك`,
  payment_legal_or_owner_signoff: arabic`دفع أو أمر قانوني أو موافقتك`,
  missing_external_secret_or_permission: arabic`كلمة مرور أو إذن لديك أنت`,
};

export const HUMAN_ONLY_REASON_LABELS_EN: Record<HumanOnlyReason, string> = {
  physical_device_or_hardware: "A device in your hands",
  personal_login_2fa_captcha: "Signing in with your account",
  payment_legal_or_owner_signoff: "A payment, a legal matter or your yes",
  missing_external_secret_or_permission: "A password or a permission that only you have",
};

export type HumanPolicyVerdict =
  | "confirmed_human"
  | "ai_doable"
  | "mixed_needs_split"
  | "missing_justification";

export type HumanPolicyEvaluation = {
  allowed: boolean;
  verdict: HumanPolicyVerdict;
  aiSignals: string[];
  humanSignals: string[];
  /** In the owner's words. Only what `requireJustification` misses is said to the manager. */
  explanationAr: string;
  explanationEn: string;
};

/** What a manager hears who wants to give the owner something that he does not have to do himself. */
export function humanOnlyRefusal({ verdict, aiSignals, humanSignals, explanationEn }: HumanPolicyEvaluation): string {
  const signals = aiSignals.join(", ");
  const why = !signals
    ? explanationEn
    : humanSignals.length > 0
      ? `Task mixes a human gate with AI-doable steps (${signals}); split it so AI executes everything it can.`
      : `AI can achieve this directly without human intervention (${signals}).`;
  return `HUMAN_ONLY_REJECTED (${verdict}): ${why}`;
}

const AI_DOABLE_RULES: ReadonlyArray<{ id: string; re: RegExp }> = [
  {
    id: "cli_scripts_builds",
    re: /\b(npm|npx|node|python|pytest|vitest|bash|powershell|df\s+-h|run-loadtest|verify-media|compile|build|lint|typecheck|unit\s+test|[a-z0-9_-]+\.(?:mjs|cjs|py|ps1|sh))\b|سكريبت|سكربت|اختبار\s+آلي|تغليف|بناء|فحص\s+df/i,
  },
  {
    id: "uploads_backups_storage",
    re: /\b(object\s+storage|s3|gcs|upload|rsync|scp|backup|sha256sums|zip64|env\s+var)\b|نسخة\s+احتياطية|رفع\s+(?:حزمة|ملف|dist|release|android|windows)|تثبيت\s+[A-Z0-9_]+/i,
  },
  {
    id: "live_http_verification_evidence",
    re: /\b(curl|http|https|wss|endpoint|health\s*check|smoke\s*test|\/api\/|80\/443|443|save\s+evidence|document\s+evidence|write\s+report)\b|التحقق\s+الحي|تأكيد\s+80\/443|حفظ\s+الدليل|توثيق\s+(?:الأدلة|التقرير|السعة)|فحص\s+443|دمج\s+القياسات/i,
  },
  {
    id: "local_windows_desktop_run",
    re: /\b([a-z0-9_-]+\.exe|clean\s+folder|windows\s+(?:package|build|zip|app))\b|حزمة\s+windows|مجلد\s+نظيف/i,
  },
  {
    id: "code_and_git",
    re: /\b(refactor|git\s+|diff|commit|patch|migration|sqlite|css|html|typescript|javascript|fix\s+bug|code\s+review)\b|تعديل\s+الشيفرة|إصلاح\s+خلل|قاعدة\s+بيانات/i,
  },
  {
    id: "web_browser_qa",
    re: /\b(browser[\s-]?harness|playwright|puppeteer|web\s+(?:ui|qa|test|flow|scrape|check)|dom\s+check|click\s+button|open\s+localhost|screenshot\s+page|browser\s+tab)\b|اختبار\s+(?:المتصفح|الويب|الواجهة)|تصفح\s+الموقع|فحص\s+الصفحة/i,
  },
  {
    id: "desktop_gui_automation",
    re: /\b(computer[\s-]?use|desktop\s+(?:gui|app|window)\s+(?:test|qa|check|click)|ui\s+automation|electron\s+window|winui|cua\s+driver)\b|اختبار\s+تطبيق\s+سطح\s+المكتب|فحص\s+النافذة|أتمتة\s+الواجهة/i,
  },
  {
    id: "mcp_connector_ops",
    re: /\b(mcp\s+(?:tool|server|connector)|room-cli\s+connectors|higgsfield|elevenlabs|supabase\s+mcp|vercel\s+mcp|linear\s+mcp|notion\s+mcp|context7)\b|موصّل\s+mcp|أدوات\s+mcp/i,
  },
  {
    id: "persistent_dev_server",
    re: /\b(dev\s+server|start\s+server|room-cli\s+terminal|pty\s+terminal|vite\s+dev|next\s+dev|watch\s+mode)\b|خادم\s+التطوير|طرفية\s+دائمة/i,
  },
];

const GENUINE_HUMAN_RULES: ReadonlyArray<{ id: string; re: RegExp }> = [
  {
    id: "physical_hardware_device",
    re: /\b(physical\s+(?:phone|device|hardware|tv)|two\s+phones|android\s+tv\s+remote|tv\s+remote|two\s+(?:different\s+)?networks|real\s+device|usb\s+cable|biometric|face\s*id|touch\s*id|nfc|camera\s+scan)\b|هاتفين|هاتف\s+فعلي|جهاز\s+android\s+tv|ريموت\s+tv|شبكتين\s+مختلفتين|الأجهزة\s+الفعلية|جهاز\s+فعلي/i,
  },
  {
    id: "personal_login_2fa_captcha",
    re: /\b(2fa|mfa|otp|captcha|recaptcha|turnstile|passkey|personal\s+login|interactive\s+login|oauth\s+consent)\b|تسجيل\s+دخول\s+شخصي|رمز\s+تحقق|كابتشا|تحقق\s+بشري/i,
  },
  {
    id: "payment_legal_store_signoff",
    re: /\b(credit\s+card|payment|checkout|billing\s+upgrade|legal\s+sign|terms\s+of\s+service|app\s+store\s+connect|google\s+play\s+console|store\s+submission|final\s+owner\s+sign-?off)\b|دفع\s+مالي|بطاقة\s+بنكية|موافقة\s+قانونية|متجر\s+التطبيقات/i,
  },
  {
    id: "external_firewall_or_missing_secret",
    re: /\b(open\s+(?:port\s+)?(?:ssh\s*)?(?:22|8443)|close\s+(?:port\s+)?(?:ssh\s*)?(?:22|8443)|firewall\s+rule|security\s+list|oci\s+console|cloud\s+console|missing\s+(?:signing\s+key|keystore|secret|token))\b|فتح\s+(?:منفذ\s+)?(?:ssh\s*)?(?:22|8443)|إغلاق\s+(?:منفذ\s+)?(?:ssh\s*)?(?:22|8443)|جدار\s+الحماية|مفتاح\s+التوقيع/i,
  },
];

export function evaluateHumanOnlyClaim(input: {
  title: string;
  targetOutcome?: string;
  description?: string;
  humanOnlyReason?: HumanOnlyReason | null;
  humanOnlyJustification?: string;
  hasAgentSubtasks?: boolean;
  requireJustification?: boolean;
}): HumanPolicyEvaluation {
  const text = `${input.title}\n${input.targetOutcome ?? ""}\n${input.description ?? ""}`;
  const signsApp = onlySignsApp(text);
  const aiSignals = [...AI_DOABLE_RULES.filter((r) => r.re.test(text)).map((r) => r.id), ...(signsApp ? ["app_signing"] : [])];
  const humanSignals = signsApp ? [] : GENUINE_HUMAN_RULES.filter((r) => r.re.test(text)).map((r) => r.id);
  const justification = (input.humanOnlyJustification ?? "").trim();

  if (input.hasAgentSubtasks) {
    return {
      allowed: false,
      verdict: "mixed_needs_split",
      aiSignals,
      humanSignals,
      explanationAr:
        arabic`في هذا العمل خطوات للفريق. سلّمه له، وتبقى لك خطوتك وحدها.`,
      explanationEn:
        "Some steps of this work are for the team. Give it the work, and only your own step stays with you.",
    };
  }

  if (aiSignals.length > 0 && humanSignals.length > 0) {
    return {
      allowed: false,
      verdict: "mixed_needs_split",
      aiSignals,
      humanSignals,
      explanationAr: arabic`بعض هذا العمل يحتاجك، وبعضه يستطيع الفريق القيام به وحده.`,
      explanationEn: "Part of this work needs you, and part of it the team can do on its own.",
    };
  }

  if (aiSignals.length > 0 && humanSignals.length === 0) {
    return {
      allowed: false,
      verdict: "ai_doable",
      aiSignals,
      humanSignals,
      explanationAr: arabic`يستطيع الفريق القيام بهذا وحده.`,
      explanationEn: "The team can do this on its own.",
    };
  }

  if (input.requireJustification) {
    if (!input.humanOnlyReason || justification.length < 15) {
      return {
        allowed: false,
        verdict: "missing_justification",
        aiSignals,
        humanSignals,
        explanationAr:
          arabic`يجب تحديد humanOnlyReason وكتابة تبرير humanOnlyJustification (15 حرفاً على الأقل) يثبت أن AI لا يستطيع تنفيذ الخطوة.`,
        explanationEn:
          "Must provide humanOnlyReason and humanOnlyJustification (>= 15 chars) proving AI cannot achieve this step.",
      };
    }
    if (
      humanSignals.length === 0 &&
      input.humanOnlyReason !== "missing_external_secret_or_permission" &&
      input.humanOnlyReason !== "payment_legal_or_owner_signoff" &&
      justification.length < 25
    ) {
      return {
        allowed: false,
        verdict: "ai_doable",
        aiSignals,
        humanSignals,
        explanationAr:
          arabic`لا توجد إشارة قاطعة لكون المهمة بشرية فقط؛ قدّم تبريراً ملموساً (>= 25 حرفاً) أو أسندها للوكيل.`,
        explanationEn:
          "No clear human-only signal found; provide concrete justification (>= 25 chars) proving why AI cannot run this, or assign to an agent.",
      };
    }
    return {
      allowed: true,
      verdict: "confirmed_human",
      aiSignals,
      humanSignals,
      explanationAr: arabic`هذه خطوة لا يقوم بها غيرك.`,
      explanationEn: "This is a step that only you can take.",
    };
  }

  if ((humanSignals.length > 0 && aiSignals.length === 0) || (input.humanOnlyReason && justification.length >= 15)) {
    return {
      allowed: true,
      verdict: "confirmed_human",
      aiSignals,
      humanSignals,
      explanationAr: arabic`هذه خطوة لا يقوم بها غيرك.`,
      explanationEn: "This is a step that only you can take.",
    };
  }

  return {
    allowed: false,
    verdict: "missing_justification",
    aiSignals,
    humanSignals,
    explanationAr:
      arabic`لم يذكر أحد لماذا تحتاجك هذه الخطوة. قد يستطيع الفريق القيام بها.`,
    explanationEn:
      "Nobody has said why this step needs you. The team may be able to take it.",
  };
}

export type AuditableTask = {
  id: string;
  projectId: string;
  title: string;
  targetOutcome?: string;
  description?: string;
  ownerKind: "agent" | "human";
  stage: string;
  humanOnlyReason?: HumanOnlyReason | null;
  humanOnlyJustification?: string;
};

export type AuditableSubtask = {
  id: string;
  taskId: string;
  title: string;
  ownerKind: "agent" | "human";
  status: string;
  humanOnlyReason?: HumanOnlyReason | null;
  humanOnlyJustification?: string;
};

export function auditSnapshotHumanItems<
  TTask extends AuditableTask,
  TSubtask extends AuditableSubtask,
>(
  snapshot: { tasks: readonly TTask[]; subtasks: readonly TSubtask[] },
  projectId?: string | null,
): {
  taskFindings: Array<{ task: TTask; evaluation: HumanPolicyEvaluation }>;
  subtaskFindings: Array<{
    subtask: TSubtask;
    task: TTask;
    evaluation: HumanPolicyEvaluation;
  }>;
  convertibleTaskIds: string[];
  convertibleSubtaskIds: string[];
  confirmedHumanTasks: number;
  confirmedHumanSubtasks: number;
} {
  const tasksInScope = snapshot.tasks.filter(
    (t) => (!projectId || t.projectId === projectId) && t.stage !== "done",
  );
  const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]));
  const taskFindings: Array<{ task: TTask; evaluation: HumanPolicyEvaluation }> = [];
  const subtaskFindings: Array<{
    subtask: TSubtask;
    task: TTask;
    evaluation: HumanPolicyEvaluation;
  }> = [];
  const convertibleTaskIds: string[] = [];
  const convertibleSubtaskIds: string[] = [];
  let confirmedHumanTasks = 0;
  let confirmedHumanSubtasks = 0;

  for (const task of tasksInScope) {
    const taskSubs = snapshot.subtasks.filter((s) => s.taskId === task.id);
    if (task.ownerKind === "human") {
      const hasAgentSubtasks = taskSubs.some((s) => s.ownerKind === "agent");
      const evaluation = evaluateHumanOnlyClaim({
        title: task.title,
        targetOutcome: task.targetOutcome,
        description: task.description,
        humanOnlyReason: task.humanOnlyReason ?? null,
        humanOnlyJustification: task.humanOnlyJustification ?? "",
        hasAgentSubtasks,
        requireJustification: false,
      });
      const subAiDoable = taskSubs.some(
        (s) =>
          s.status !== "done" &&
          s.ownerKind === "human" &&
          !evaluateHumanOnlyClaim({
            title: s.title,
            humanOnlyReason: s.humanOnlyReason ?? null,
            humanOnlyJustification: s.humanOnlyJustification ?? "",
            requireJustification: false,
          }).allowed,
      );
      const effectiveEval: HumanPolicyEvaluation =
        evaluation.allowed && subAiDoable
          ? {
              allowed: false,
              verdict: "mixed_needs_split",
              aiSignals: [...evaluation.aiSignals, "ai_doable_subtask"],
              humanSignals: evaluation.humanSignals,
              explanationAr:
                arabic`في هذا العمل خطوات يستطيع الفريق القيام بها. سلّمه له، وتبقى لك خطواتك وحدها.`,
              explanationEn:
                "The team can take some steps of this work. Give it the work, and only your own steps stay with you.",
            }
          : evaluation;
      taskFindings.push({ task, evaluation: effectiveEval });
      if (effectiveEval.allowed) {
        confirmedHumanTasks += 1;
      } else {
        convertibleTaskIds.push(task.id);
      }
    }

    for (const sub of taskSubs) {
      if (sub.ownerKind !== "human" || sub.status === "done") continue;
      const parentTask = taskById.get(sub.taskId) ?? task;
      const evaluation = evaluateHumanOnlyClaim({
        title: sub.title,
        humanOnlyReason: sub.humanOnlyReason ?? null,
        humanOnlyJustification: sub.humanOnlyJustification ?? "",
        requireJustification: false,
      });
      subtaskFindings.push({ subtask: sub, task: parentTask, evaluation });
      if (evaluation.allowed) {
        confirmedHumanSubtasks += 1;
      } else {
        convertibleSubtaskIds.push(sub.id);
      }
    }
  }

  return {
    taskFindings,
    subtaskFindings,
    convertibleTaskIds,
    convertibleSubtaskIds,
    confirmedHumanTasks,
    confirmedHumanSubtasks,
  };
}
