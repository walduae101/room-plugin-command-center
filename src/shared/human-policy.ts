/**
 * Browser-safe Human-Only Policy evaluator for Cloudroom Command Center.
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
  physical_device_or_hardware: "جهاز أو عتاد فعلي",
  personal_login_2fa_captcha: "دخول شخصي / 2FA / CAPTCHA",
  payment_legal_or_owner_signoff: "دفع / موافقة قانونية / اعتماد نهائي",
  missing_external_secret_or_permission: "سر أو صلاحية سحابية خارجية مفقودة",
};

export const HUMAN_ONLY_REASON_LABELS_EN: Record<HumanOnlyReason, string> = {
  physical_device_or_hardware: "Physical device / hardware",
  personal_login_2fa_captcha: "Personal login / 2FA / CAPTCHA",
  payment_legal_or_owner_signoff: "Payment / legal / owner sign-off",
  missing_external_secret_or_permission: "Missing external secret / permission",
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
  explanationAr: string;
  explanationEn: string;
};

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
  const aiSignals = AI_DOABLE_RULES.filter((r) => r.re.test(text)).map((r) => r.id);
  const humanSignals = GENUINE_HUMAN_RULES.filter((r) => r.re.test(text)).map((r) => r.id);
  const justification = (input.humanOnlyJustification ?? "").trim();

  if (input.hasAgentSubtasks) {
    return {
      allowed: false,
      verdict: "mixed_needs_split",
      aiSignals,
      humanSignals,
      explanationAr:
        "هذه المهمة تحتوي مهام فرعية للوكيل الآلي؛ يجب أن تبقى للوكيل (Swarm) مع فصل الخطوة البشرية الحتمية فقط.",
      explanationEn:
        "This task contains agent subtasks; keep the task assigned to an agent/Swarm and isolate only the irreducible human-only gate.",
    };
  }

  if (aiSignals.length > 0 && humanSignals.length > 0) {
    return {
      allowed: false,
      verdict: "mixed_needs_split",
      aiSignals,
      humanSignals,
      explanationAr: `المهمة تخلط بين خطوة بشرية وخطوات يستطيع AI تنفيذها (${aiSignals.join(", ")})؛ يجب فصلها لينفذ AI كل ما يمكنه.`,
      explanationEn: `Task mixes a human gate with AI-doable steps (${aiSignals.join(", ")}); split it so AI executes everything it can.`,
    };
  }

  if (aiSignals.length > 0 && humanSignals.length === 0) {
    return {
      allowed: false,
      verdict: "ai_doable",
      aiSignals,
      humanSignals,
      explanationAr: `يستطيع AI تنفيذ هذه المهمة مباشرة دون تدخل بشري (${aiSignals.join(", ")}).`,
      explanationEn: `AI can achieve this directly without human intervention (${aiSignals.join(", ")}).`,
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
          "يجب تحديد humanOnlyReason وكتابة تبرير humanOnlyJustification (15 حرفاً على الأقل) يثبت أن AI لا يستطيع تنفيذ الخطوة.",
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
          "لا توجد إشارة قاطعة لكون المهمة بشرية فقط؛ قدّم تبريراً ملموساً (>= 25 حرفاً) أو أسندها للوكيل.",
        explanationEn:
          "No clear human-only signal found; provide concrete justification (>= 25 chars) proving why AI cannot run this, or assign to an agent.",
      };
    }
    return {
      allowed: true,
      verdict: "confirmed_human",
      aiSignals,
      humanSignals,
      explanationAr: "خطوة بشرية مؤكدة بمبرر موثّق.",
      explanationEn: "Confirmed human-only step with documented justification.",
    };
  }

  if (humanSignals.length > 0 && aiSignals.length === 0) {
    return {
      allowed: true,
      verdict: "confirmed_human",
      aiSignals,
      humanSignals,
      explanationAr: "خطوة بشرية مؤكدة.",
      explanationEn: "Confirmed human-only step.",
    };
  }

  if (input.humanOnlyReason && justification.length >= 15) {
    return {
      allowed: true,
      verdict: "confirmed_human",
      aiSignals,
      humanSignals,
      explanationAr: "خطوة بشرية مؤكدة بمبرر موثّق.",
      explanationEn: "Confirmed human-only step with documented justification.",
    };
  }

  return {
    allowed: false,
    verdict: "missing_justification",
    aiSignals,
    humanSignals,
    explanationAr:
      "لم يُثبت أن هذه الخطوة تتطلب تدخلاً بشرياً حتمياً — يُنصح بتحويلها للوكيل الآلي.",
    explanationEn:
      "Unverified human-only claim — recommended to hand off to AI.",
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
                "المهمة تضم خطوات فرعية يستطيع AI تنفيذها؛ يجب تحويل المهمة للوكيل مع إبقاء الخطوات الجسدية الحتمية فقط للبشر.",
              explanationEn:
                "Task includes AI-doable subtasks; hand the task to AI while keeping only genuine physical steps human-only.",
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
