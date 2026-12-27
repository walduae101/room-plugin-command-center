import { useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  CAPABILITY_PERMISSION_MODES,
  DEFAULT_PHONE_PUSH_SETTINGS,
  DEFAULT_PROJECT_BUDGET_POLICY,
  defaultCapabilityPolicyForMode,
  resolveTextDir,
  type CapabilityInventory,
  type CapabilityPermissionMode,
  type ExecutionCapabilityPolicy,
  type PhonePushSettings,
  type ProjectBudgetPolicy,
  type ProjectProfile,
} from "../shared/ui-model";
import { applySnapshot } from "./store";

export type CapabilitiesHubSections = "all" | "capabilities" | "alerts" | "budget";

type CapabilitiesHubProps = {
  project: ProjectProfile | null;
  capabilities: CapabilityInventory | null | undefined;
  phonePushSettings?: PhonePushSettings;
  locale: "ar" | "en";
  sections?: CapabilitiesHubSections;
};

type ToggleDef = {
  key: keyof Omit<ExecutionCapabilityPolicy, "defaultPermissionMode">;
  ar: string;
  en: string;
  hintAr: string;
  hintEn: string;
};

const PERM_LABELS_AR: Record<CapabilityPermissionMode, string> = {
  inherit: "افتراضي النظام",
  "accept-edits": "قبول التعديلات",
  auto: "تلقائي (Auto)",
  full: "صلاحيات كاملة (Full)",
};

const PERM_LABELS_EN: Record<CapabilityPermissionMode, string> = {
  inherit: "Inherit",
  "accept-edits": "Accept edits",
  auto: "Auto",
  full: "Full access",
};

const ESSENTIAL_TOGGLES: readonly ToggleDef[] = [
  {
    key: "allowBrowserAutomation",
    ar: "المتصفح المدمج و browser-harness",
    en: "Built-in browser & browser-harness",
    hintAr: "تصفّح الصفحات وفحص الواجهات والتقاط اللقطات تلقائياً",
    hintEn: "Browse pages, inspect live UI, and capture screenshots",
  },
  {
    key: "allowMcpConnectors",
    ar: "موصّلات MCP (Connectors)",
    en: "MCP Connectors",
    hintAr: "استخدام أدوات خارجية متصلة عبر MCP مثل GitHub وFigma",
    hintEn: "Use connected external MCP servers and tools",
  },
  {
    key: "autoApproveSafeInteractions",
    ar: "موافقة آلية على الأوامر الآمنة و Computer Use (للجلسة فقط)",
    en: "Auto-approve safe approvals & thread-scoped Computer Use",
    hintAr: "يتجاوز التوقف المتكرر للأوامر الآمنة ضمن الجلسة الحالية فقط",
    hintEn: "Avoids repetitive prompts for safe thread-scoped actions",
  },
  {
    key: "neverEscalateCodeBugsToHuman",
    ar: "عدم تصعيد أخطاء الكود للبشر (إصلاح ذاتي حتى 4 دورات)",
    en: "Never escalate code bugs to human (self-heal up to 4 cycles)",
    hintAr: "يعالج أخطاء البناء والاختبارات ذاتياً قبل تنبيهك",
    hintEn: "Self-heals build and test failures before interrupting you",
  },
  {
    key: "allowStagingDeploys",
    ar: "السماح بالنشر التجريبي (staging / preview / QA)",
    en: "Allow staging / preview / QA deploys autonomously",
    hintAr: "ينشر نسخ المعاينة فقط دون المساس بالإنتاج",
    hintEn: "Deploys preview/QA environments only, never production",
  },
];

const ADVANCED_TOGGLES: readonly ToggleDef[] = [
  {
    key: "allowComputerUse",
    ar: "التحكم بسطح المكتب (Computer Use)",
    en: "Desktop Computer Use",
    hintAr: "التفاعل مع تطبيقات سطح المكتب عند الحاجة",
    hintEn: "Interact with desktop windows when needed",
  },
  {
    key: "allowPersistentTerminals",
    ar: "الطرفيات الدائمة (PTY Terminals)",
    en: "Persistent PTY terminals",
    hintAr: "تشغيل جلسات طرفية مستمرة لخوادم التطوير",
    hintEn: "Keep long-running dev server terminals alive",
  },
  {
    key: "allowExternalPluginsCli",
    ar: "أدوات الإضافات (forage / github / secrets)",
    en: "Plugin CLIs (forage / github / secrets)",
    hintAr: "الوصول إلى أدوات سطر الأوامر الخاصة بالإضافة",
    hintEn: "Use installed plugin CLI tools",
  },
  {
    key: "allowLiveTakeover",
    ar: "التولّي الحي ثنائي الاتجاه",
    en: "Bidirectional Live Takeover",
    hintAr: "يسمح لك باستلام التحكم من الوكيل ثم إرجاعه بسلاسة",
    hintEn: "Take over from an agent and hand control back cleanly",
  },
  {
    key: "autoUnhideOnTakeover",
    ar: "إظهار الجلسة تلقائياً عند التولّي",
    en: "Auto-unhide thread on takeover",
    hintAr: "يظهر المحادثة المخفية فوراً إذا احتاجت تدخّلك",
    hintEn: "Reveals hidden threads immediately when takeover starts",
  },
  {
    key: "allowLocalModelFallback",
    ar: "تفعيل الاحتياطي المحلي (Ollama / LM Studio)",
    en: "Allow local model fallback (Ollama / LM Studio)",
    hintAr: "يستخدم النماذج المحلية عند تعثّر المزوّد السحابي",
    hintEn: "Uses local engines when cloud providers are unavailable",
  },
  {
    key: "autoAnswerRoutineQuestions",
    ar: "إجابة آلية على الأسئلة الروتينية (مع إبقاء الأسرار للمالك)",
    en: "Auto-answer routine agent questions (leave secrets/gates to owner)",
    hintAr: "يجيب عن الأسئلة البديهية ويبقي القرارات الحساسة لك",
    hintEn: "Resolves routine clarifications while reserving gates for you",
  },
  {
    key: "autoContinuePrematureIdle",
    ar: "متابعة تلقائية عند التوقف المبكر للوكلاء (حتى 3 مرات)",
    en: "Auto-continue premature worker idle (up to 3 nudges)",
    hintAr: "يوقظ الوكيل تلقائياً إذا توقف قبل إكمال المهمة",
    hintEn: "Nudges agents if they stop before finishing the task",
  },
];

const CAPABILITY_PRESETS: ReadonlyArray<{
  id: "balanced" | "max_autonomy" | "conservative";
  ar: string;
  en: string;
  descAr: string;
  descEn: string;
  policy: ExecutionCapabilityPolicy;
}> = [
  {
    id: "conservative",
    ar: "محافظ وآمن",
    en: "Safe & Manual",
    descAr: "يسألك قبل القرارات الحساسة والأوامر",
    descEn: "Checks with you before key steps",
    policy: {
      defaultPermissionMode: "accept-edits",
      allowBrowserAutomation: true,
      allowMcpConnectors: true,
      allowComputerUse: false,
      allowPersistentTerminals: true,
      allowExternalPluginsCli: false,
      allowLiveTakeover: true,
      autoUnhideOnTakeover: true,
      allowLocalModelFallback: false,
      autoApproveSafeInteractions: false,
      autoAnswerRoutineQuestions: false,
      autoContinuePrematureIdle: false,
      neverEscalateCodeBugsToHuman: false,
      allowStagingDeploys: false,
    },
  },
  {
    id: "balanced",
    ar: "متوازن (موصى به)",
    en: "Balanced (Recommended)",
    descAr: "أدوات ذكية وإصلاح ذاتي مع حماية الإنتاج",
    descEn: "Smart self-healing while keeping production guarded",
    policy: {
      defaultPermissionMode: "auto",
      allowBrowserAutomation: true,
      allowMcpConnectors: true,
      allowComputerUse: false,
      allowPersistentTerminals: true,
      allowExternalPluginsCli: true,
      allowLiveTakeover: true,
      autoUnhideOnTakeover: true,
      allowLocalModelFallback: true,
      autoApproveSafeInteractions: true,
      autoAnswerRoutineQuestions: true,
      autoContinuePrematureIdle: true,
      neverEscalateCodeBugsToHuman: true,
      allowStagingDeploys: false,
    },
  },
  {
    id: "max_autonomy",
    ar: "استقلالية قصوى",
    en: "Max Autonomy",
    descAr: "كامل الأدوات والموافقات الآلية والنشر التجريبي",
    descEn: "Full tools, auto-approvals, and staging deploys",
    policy: {
      defaultPermissionMode: "full",
      allowBrowserAutomation: true,
      allowMcpConnectors: true,
      allowComputerUse: true,
      allowPersistentTerminals: true,
      allowExternalPluginsCli: true,
      allowLiveTakeover: true,
      autoUnhideOnTakeover: true,
      allowLocalModelFallback: true,
      autoApproveSafeInteractions: true,
      autoAnswerRoutineQuestions: true,
      autoContinuePrematureIdle: true,
      neverEscalateCodeBugsToHuman: true,
      allowStagingDeploys: true,
    },
  },
];

const PHONE_PUSH_EVENTS: ReadonlyArray<{
  key: "onTakeover" | "onInteraction" | "onEscalation" | "onMergeConflict" | "onMilestone";
  ar: string;
  en: string;
}> = [
  { key: "onTakeover", ar: "طلب تولّي حي", en: "Live takeover request" },
  { key: "onInteraction", ar: "موافقة أداة / Computer Use", en: "Tool / Computer Use approval" },
  { key: "onEscalation", ar: "تصعيد عاجل / تنبيه ميزانية", en: "Urgent escalation / budget alert" },
  { key: "onMergeConflict", ar: "تعارض دمج Git", en: "Merge conflict" },
  { key: "onMilestone", ar: "اكتمال معلم (هادئ)", en: "Milestone completed (quiet)" },
];

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({
  value: h,
  label: `${String(h).padStart(2, "0")}:00`,
}));

const POLICY_BOOLEAN_KEYS: ReadonlyArray<
  keyof Omit<ExecutionCapabilityPolicy, "defaultPermissionMode">
> = [...ESSENTIAL_TOGGLES, ...ADVANCED_TOGGLES].map((t) => t.key);

function policyMatchesPreset(
  policy: ExecutionCapabilityPolicy,
  preset: ExecutionCapabilityPolicy,
): boolean {
  if (policy.defaultPermissionMode !== preset.defaultPermissionMode) return false;
  return POLICY_BOOLEAN_KEYS.every((k) => Boolean(policy[k]) === Boolean(preset[k]));
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function PillSwitchRow({
  checked,
  disabled,
  label,
  hint,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  hint?: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className={`cc-switch-row${disabled ? " cc-switch-row-disabled" : ""}`}>
      <span className="cc-switch-copy">
        <span className="cc-switch-label">{label}</span>
        {hint ? <span className="cc-switch-hint">{hint}</span> : null}
      </span>
      <span className="cc-switch">
        <input
          type="checkbox"
          role="switch"
          className="cc-switch-input"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="cc-switch-track" aria-hidden="true">
          <span className="cc-switch-thumb" />
        </span>
      </span>
    </label>
  );
}

/**
 * Full-Capability & MCP Hub (Orchestration v3.0 + Settings Studio).
 * Supports focused `sections` splitting when embedded inside SettingsStudio while
 * keeping standalone `sections="all"` backwards-compatible for existing tests.
 * Zero-zod, browser-safe, RTL/LTR compliant with Western numerals 0-9.
 */
export function CapabilitiesHub({
  project,
  capabilities: initialCaps,
  phonePushSettings,
  locale,
  sections = "all",
}: CapabilitiesHubProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";
  const showCaps = sections === "all" || sections === "capabilities";
  const showAlerts = sections === "all" || sections === "alerts";
  const showBudget = sections === "all" || sections === "budget";

  const [caps, setCaps] = useState<CapabilityInventory | null>(initialCaps ?? null);
  const [pushPrefs, setPushPrefs] = useState<PhonePushSettings>(
    phonePushSettings ?? DEFAULT_PHONE_PUSH_SETTINGS,
  );
  const [optimisticPolicy, setOptimisticPolicy] = useState<
    Partial<ExecutionCapabilityPolicy>
  >({});
  const [pendingPolicyKeys, setPendingPolicyKeys] = useState<Record<string, boolean>>({});
  const [pendingPushKeys, setPendingPushKeys] = useState<Record<string, boolean>>({});
  const [dailyLimitDraft, setDailyLimitDraft] = useState<string>("");
  const [softPctDraft, setSoftPctDraft] = useState<string>("80");
  const [hardPauseDraft, setHardPauseDraft] = useState<boolean>(false);
  const [qaHoursDraft, setQaHoursDraft] = useState<number>(0);
  const [budgetEdited, setBudgetEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [customName, setCustomName] = useState("");
  const [customUrl, setCustomUrl] = useState("");
  const [customUrlError, setCustomUrlError] = useState<string | null>(null);

  useEffect(() => {
    if (phonePushSettings) setPushPrefs(phonePushSettings);
  }, [phonePushSettings]);

  const bpDailyLimit = project?.budgetPolicy?.dailyTokenLimit ?? null;
  const bpSoftPct = project?.budgetPolicy?.softAlertPct ?? 80;
  const bpHardPause = Boolean(project?.budgetPolicy?.hardPauseOnCap);
  const bpQaHours = project?.scheduledQaIntervalHours ?? 0;

  useEffect(() => {
    setOptimisticPolicy({});
    setPendingPolicyKeys({});
    setBudgetEdited(false);
  }, [project?.projectId]);

  useEffect(() => {
    if (budgetEdited) return;
    setDailyLimitDraft(bpDailyLimit ? String(bpDailyLimit) : "");
    setSoftPctDraft(String(bpSoftPct));
    setHardPauseDraft(bpHardPause);
    setQaHoursDraft(bpQaHours);
  }, [project?.projectId, bpDailyLimit, bpSoftPct, bpHardPause, bpQaHours, budgetEdited]);

  useEffect(() => {
    if (initialCaps) setCaps(initialCaps);
  }, [initialCaps]);

  const capsReqIdRef = useRef(0);

  const refreshCaps = async (force = true) => {
    const reqId = ++capsReqIdRef.current;
    setRefreshing(true);
    try {
      const res = await rpc.call("getCapabilitiesAndPolicies", {
        force,
        projectId: project?.projectId ?? null,
      });
      if (reqId !== capsReqIdRef.current) return;
      if (res.capabilities) setCaps(res.capabilities);
      applySnapshot(res.snapshot, { source: force ? "rpc" : "hydrate" });
      if (force) {
        toast.success(ar ? "تم تحديث جرد القدرات الحيّة" : "Live capabilities refreshed");
      }
    } catch (err) {
      if (reqId !== capsReqIdRef.current) return;
      if (force) toast.error(String(err).slice(0, 100));
    } finally {
      if (reqId === capsReqIdRef.current) setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!showCaps) return;
    void refreshCaps(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.projectId, showCaps]);

  const basePolicy: ExecutionCapabilityPolicy | null = project
    ? (project.capabilityPolicy ?? defaultCapabilityPolicyForMode(project.autonomyMode))
    : null;

  const effectivePolicy: ExecutionCapabilityPolicy | null = basePolicy
    ? { ...basePolicy, ...optimisticPolicy }
    : null;

  const activePresetId = useMemo(() => {
    if (!effectivePolicy) return null;
    const match = CAPABILITY_PRESETS.find((p) =>
      policyMatchesPreset(effectivePolicy, p.policy),
    );
    return match?.id ?? null;
  }, [effectivePolicy]);

  const advancedEnabledCount = effectivePolicy
    ? ADVANCED_TOGGLES.filter((t) => Boolean(effectivePolicy[t.key])).length
    : 0;

  const updatePolicy = async (
    patch: Partial<ExecutionCapabilityPolicy>,
    opts?: { isPreset?: boolean; presetLabel?: string },
  ) => {
    if (!project) return;
    const keys = Object.keys(patch);
    const prevOptimistic = { ...optimisticPolicy };
    setOptimisticPolicy((prev) => ({ ...prev, ...patch }));
    if (opts?.isPreset) {
      setBusy(true);
    } else {
      setPendingPolicyKeys((prev) => {
        const next = { ...prev };
        for (const k of keys) next[k] = true;
        return next;
      });
    }
    try {
      const res = await rpc.call("updateProjectCapabilityPolicy", {
        projectId: project.projectId,
        policy: patch,
      });
      setOptimisticPolicy((prev) => {
        const next = { ...prev };
        for (const k of keys) {
          delete next[k as keyof ExecutionCapabilityPolicy];
        }
        return next;
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        opts?.presetLabel
          ? ar
            ? `تم تطبيق نمط: ${opts.presetLabel}`
            : `Applied preset: ${opts.presetLabel}`
          : ar
            ? "تم تحديث سياسة قدرات المشروع"
            : "Capability policy updated",
      );
    } catch (err) {
      setOptimisticPolicy(prevOptimistic);
      toast.error(String(err).slice(0, 100));
    } finally {
      if (opts?.isPreset) {
        setBusy(false);
      } else {
        setPendingPolicyKeys((prev) => {
          const next = { ...prev };
          for (const k of keys) delete next[k];
          return next;
        });
      }
    }
  };

  const handleConnectMcp = async (slugOrName: string, url?: string) => {
    const cleanName = slugOrName.trim();
    if (!cleanName) return;
    const cleanUrl = url?.trim() ?? "";
    if (url !== undefined) {
      if (!isValidHttpUrl(cleanUrl)) {
        setCustomUrlError(
          ar
            ? "أدخل رابطاً صالحاً يبدأ بـ http:// أو https://"
            : "Enter a valid http:// or https:// URL",
        );
        return;
      }
      setCustomUrlError(null);
    }
    setBusy(true);
    try {
      const res = await rpc.call("connectMcpConnector", {
        slugOrName: cleanName,
        ...(cleanUrl ? { url: cleanUrl } : {}),
      });
      setCaps(res.capabilities);
      applySnapshot(res.snapshot, { source: "rpc" });
      if (res.ok) {
        setCustomName("");
        setCustomUrl("");
        setCustomUrlError(null);
        toast.success(
          res.authUrl
            ? ar
              ? `بدأ ربط ${cleanName} — أكمل تسجيل الدخول OAuth في المتصفح`
              : `OAuth started for ${cleanName} — finish sign-in in browser`
            : ar
              ? `تم ربط موصّل MCP: ${cleanName}`
              : `Connected MCP: ${cleanName}`,
        );
      } else {
        toast.error(res.message || (ar ? "تعذّر ربط الموصّل" : "Could not connect MCP"));
      }
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshMcp = async (name: string) => {
    setBusy(true);
    try {
      const res = await rpc.call("refreshMcpConnector", { name });
      setCaps(res.capabilities);
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar ? `تم تحديث أدوات ${name}` : `Refreshed tools for ${name}`,
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeCu = async (threadId: string) => {
    setBusy(true);
    try {
      const res = await rpc.call("revokeComputerUseGrant", { threadId });
      setCaps(res.capabilities);
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar
          ? "تم سحب صلاحية Computer Use من الجلسة"
          : "Revoked Computer Use grant",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusy(false);
    }
  };

  const updatePush = async (patch: Partial<PhonePushSettings>) => {
    const prevPrefs = pushPrefs;
    const keys = Object.keys(patch);
    setPushPrefs({ ...prevPrefs, ...patch });
    setPendingPushKeys((prev) => {
      const next = { ...prev };
      for (const k of keys) next[k] = true;
      return next;
    });
    try {
      const res = await rpc.call("updatePhonePushSettings", { settings: patch });
      setPushPrefs(res.settings);
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? "تم حفظ إعدادات إشعارات الجوال" : "Phone push settings saved");
    } catch (err) {
      setPushPrefs(prevPrefs);
      toast.error(String(err).slice(0, 100));
    } finally {
      setPendingPushKeys((prev) => {
        const next = { ...prev };
        for (const k of keys) delete next[k];
        return next;
      });
    }
  };

  const currentBudget: ProjectBudgetPolicy =
    project?.budgetPolicy ?? DEFAULT_PROJECT_BUDGET_POLICY;
  const normalizedDraftLimit = (() => {
    const trimmed = dailyLimitDraft.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? Math.max(1000, Math.round(n)) : null;
  })();
  const normalizedDraftSoft = Math.max(
    10,
    Math.min(99, Math.round(Number(softPctDraft) || 80)),
  );
  const budgetDirty = Boolean(
    project &&
      (normalizedDraftLimit !== (currentBudget.dailyTokenLimit ?? null) ||
        normalizedDraftSoft !== (currentBudget.softAlertPct ?? 80) ||
        hardPauseDraft !== Boolean(currentBudget.hardPauseOnCap) ||
        qaHoursDraft !== (project.scheduledQaIntervalHours ?? 0)),
  );

  const saveBudgetAndQa = async () => {
    if (!project) return;
    setBusy(true);
    const parsedLimit = normalizedDraftLimit;
    const parsedSoft = normalizedDraftSoft;
    try {
      const res = await rpc.call("updateProjectBudgetPolicy", {
        projectId: project.projectId,
        budgetPolicy: {
          dailyTokenLimit: Number.isFinite(parsedLimit ?? NaN) ? parsedLimit : null,
          softAlertPct: parsedSoft,
          hardPauseOnCap: hardPauseDraft,
        },
        scheduledQaIntervalHours: qaHoursDraft,
      });
      setDailyLimitDraft(parsedLimit ? String(parsedLimit) : "");
      setSoftPctDraft(String(parsedSoft));
      setBudgetEdited(false);
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? "تم حفظ الميزانية والفحص الدوري" : "Budget & QA policy saved");
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusy(false);
    }
  };

  const connectedNames = new Set((caps?.connectors ?? []).map((c) => c.name.toLowerCase()));
  const availableCatalog = (caps?.connectorCatalog ?? []).filter(
    (entry) => !connectedNames.has(entry.slug.toLowerCase()),
  );
  const trimmedCatalogQuery = catalogQuery.trim().toLowerCase();
  const filteredCatalog = trimmedCatalogQuery
    ? availableCatalog.filter(
        (entry) =>
          entry.label.toLowerCase().includes(trimmedCatalogQuery) ||
          entry.slug.toLowerCase().includes(trimmedCatalogQuery) ||
          entry.description.toLowerCase().includes(trimmedCatalogQuery),
      )
    : availableCatalog.slice(0, 24);

  return (
    <div className="cc-settings-stack" dir={dir}>
      {showCaps ? (
        <section className="cc-cap-hub" aria-label={ar ? "القدرات الكاملة وموصّلات MCP" : "Capabilities & MCP Hub"}>
          <div className="cc-row-between">
            <div className="cc-cap-head-copy">
              <h3 className="cc-section-title">
                {ar ? "القدرات الكاملة وموصّلات MCP" : "Capabilities & MCP Hub"}
              </h3>
              <p className="cc-muted">
                {ar
                  ? "اختر نمطاً جاهزاً بنقرة واحدة، ثم خصّص الأدوات أو اربط موصّلات MCP."
                  : "Pick a simple preset, then fine-tune tools or connect MCP servers."}
              </p>
            </div>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-settings-action-btn"
              disabled={busy || refreshing}
              onClick={() => void refreshCaps(true)}
            >
              {refreshing ? (ar ? "يحدّث..." : "Refreshing...") : ar ? "تحديث القدرات" : "Refresh"}
            </button>
          </div>

          {/* Compact Live Health Strip */}
          <div className="cc-chip-row cc-cap-status-row">
            <span className="cc-meta-chip">
              {caps?.hostName ? (
                <bdi dir="ltr">{`${caps.hostName} (${caps.platform ?? "os"}, max: ${caps.maxPermissionMode ?? "auto"})`}</bdi>
              ) : ar ? (
                "المضيف: جاري الفحص"
              ) : (
                "Host: probing"
              )}
            </span>
            <span className={`cc-meta-chip ${caps?.browserWindowAvailable ? "cc-cap-ok" : ""}`}>
              {ar
                ? `المتصفح المدمج: ${caps?.browserWindowAvailable ? "متصل" : "غير متاح"}`
                : `Built-in browser: ${caps?.browserWindowAvailable ? "ready" : "offline"}`}
            </span>
            <span className={`cc-meta-chip ${caps?.browserHarnessInstalled ? "cc-cap-ok" : ""}`}>
              <bdi dir="ltr">browser-harness</bdi>:{" "}
              {ar
                ? caps?.browserHarnessInstalled
                  ? "مثبّت"
                  : "غير مثبّت"
                : caps?.browserHarnessInstalled
                  ? "ready"
                  : "missing"}
            </span>
            <span className={`cc-meta-chip ${caps?.computerUseRunning ? "cc-cap-ok" : ""}`}>
              <bdi dir="ltr">Computer Use</bdi>:{" "}
              {ar
                ? caps?.computerUseRunning
                  ? "نشط"
                  : "متوقف"
                : caps?.computerUseRunning
                  ? "running"
                  : "off"}
            </span>
            <span className="cc-meta-chip">
              {ar ? "المهارات: " : "Skills: "}
              <span className="cc-ltr-num">{caps?.skillCount ?? 0}</span>
            </span>
          </div>

          {/* Active Computer Use Safety Revoke Bar */}
          {(caps?.computerUseActiveThreadIds ?? []).length > 0 ? (
            <div className="cc-cap-safety-bar">
              <span className="cc-item-title">
                {ar
                  ? `جلسات تملك إذن Computer Use الآن (${caps!.computerUseActiveThreadIds.length})`
                  : `Threads holding Computer Use access (${caps!.computerUseActiveThreadIds.length})`}
              </span>
              <div className="cc-row-actions">
                {caps!.computerUseActiveThreadIds.map((tid) => (
                  <button
                    key={tid}
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger cc-settings-action-btn"
                    disabled={busy}
                    onClick={() => void handleRevokeCu(tid)}
                  >
                    {ar ? `سحب الصلاحية (${tid.slice(-6)})` : `Revoke (${tid.slice(-6)})`}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* Project Capability Presets + Essential & Collapsible Advanced Switches */}
          {project && effectivePolicy ? (
            <div className="cc-settings-section">
              <div className="cc-row-between">
                <span className="cc-label">
                  {ar
                    ? `نمط قدرات مشروع: ${project.name}`
                    : `Capability preset for ${project.name}`}
                </span>
                <span className="cc-meta-chip">
                  {ar ? PERM_LABELS_AR[effectivePolicy.defaultPermissionMode] : PERM_LABELS_EN[effectivePolicy.defaultPermissionMode]}
                </span>
              </div>

              <div className="cc-preset-strip" role="group" aria-label={ar ? "أنماط القدرات الجاهزة" : "Capability presets"}>
                {CAPABILITY_PRESETS.map((preset) => {
                  const selected = activePresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`cc-preset-card${selected ? " cc-preset-card-active" : ""}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() =>
                        void updatePolicy(preset.policy, {
                          isPreset: true,
                          presetLabel: ar ? preset.ar : preset.en,
                        })
                      }
                    >
                      <strong className="cc-preset-title">{ar ? preset.ar : preset.en}</strong>
                      <span className="cc-preset-desc">{ar ? preset.descAr : preset.descEn}</span>
                    </button>
                  );
                })}
              </div>

              <div className="cc-switch-list" role="group" aria-label={ar ? "الصلاحيات الأساسية" : "Essential permissions"}>
                {ESSENTIAL_TOGGLES.map((item) => (
                  <PillSwitchRow
                    key={item.key}
                    checked={Boolean(effectivePolicy[item.key])}
                    disabled={busy || Boolean(pendingPolicyKeys[item.key])}
                    label={ar ? item.ar : item.en}
                    hint={ar ? item.hintAr : item.hintEn}
                    onChange={(next) => void updatePolicy({ [item.key]: next })}
                  />
                ))}
              </div>

              <details className="cc-settings-disclosure">
                <summary className="cc-settings-disclosure-summary">
                  <span>
                    {ar
                      ? `خيارات متقدمة (${ADVANCED_TOGGLES.length})`
                      : `Advanced controls (${ADVANCED_TOGGLES.length})`}
                  </span>
                  <span className="cc-chip-row">
                    <span className="cc-meta-chip cc-ltr-num">
                      {advancedEnabledCount}/{ADVANCED_TOGGLES.length}
                    </span>
                    <span className="cc-disclosure-caret" aria-hidden="true">
                      ▾
                    </span>
                  </span>
                </summary>

                <div className="cc-settings-disclosure-body">
                  <div className="cc-row-between cc-switch-row">
                    <span className="cc-switch-copy">
                      <span className="cc-switch-label">
                        {ar
                          ? `صلاحيات التنفيذ الافتراضية لمشروع: ${project.name}`
                          : `Default permission mode for ${project.name}`}
                      </span>
                      <span className="cc-switch-hint">
                        {ar
                          ? "يحدد مستوى الأذونات التلقائي عند تشغيل جلسة جديدة"
                          : "Sets the default permission boundary for new threads"}
                      </span>
                    </span>
                    <select
                      className="cc-select cc-hour-select"
                      value={effectivePolicy.defaultPermissionMode}
                      disabled={busy || Boolean(pendingPolicyKeys.defaultPermissionMode)}
                      aria-label={ar ? "صلاحيات التنفيذ" : "Default permission mode"}
                      onChange={(e) =>
                        void updatePolicy({
                          defaultPermissionMode: e.target.value as CapabilityPermissionMode,
                        })
                      }
                    >
                      {CAPABILITY_PERMISSION_MODES.map((m) => (
                        <option key={m} value={m}>
                          {ar ? PERM_LABELS_AR[m] : PERM_LABELS_EN[m]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="cc-switch-list">
                    {ADVANCED_TOGGLES.map((item) => (
                      <PillSwitchRow
                        key={item.key}
                        checked={Boolean(effectivePolicy[item.key])}
                        disabled={busy || Boolean(pendingPolicyKeys[item.key])}
                        label={ar ? item.ar : item.en}
                        hint={ar ? item.hintAr : item.hintEn}
                        onChange={(next) => void updatePolicy({ [item.key]: next })}
                      />
                    ))}
                  </div>
                </div>
              </details>
            </div>
          ) : (
            <p className="cc-settings-empty-hint">
              {ar
                ? "اختر مشروعاً من القائمة العلوية لضبط نمط قدراته وصلاحياته، أو أدر موصّلات MCP العامة أدناه."
                : "Select a project from the top bar to customize its capability preset, or manage MCP connectors below."}
            </p>
          )}

          {/* Local Fallback Models */}
          <div className="cc-settings-section">
            <span className="cc-label">
              {ar ? (
                <>
                  النماذج المحلية المكتشفة{" "}
                  <span className="cc-ltr-num">({caps?.localModels?.length ?? 0})</span>
                </>
              ) : (
                `Detected Local Models (${caps?.localModels?.length ?? 0})`
              )}
            </span>
            {(caps?.localModels ?? []).length > 0 ? (
              <div className="cc-chip-row">
                {(caps?.localModels ?? []).map((lm) => (
                  <span key={lm.id} className="cc-meta-chip cc-cap-ok cc-ltr-num" dir="ltr">
                    {lm.label} ({lm.engine})
                  </span>
                ))}
              </div>
            ) : (
              <p className="cc-muted">
                {ar
                  ? "لم يُكتشف نموذج محلي حالياً (Ollama / LM Studio)."
                  : "No local models detected right now (Ollama / LM Studio)."}
              </p>
            )}
          </div>

          {/* MCP Connectors Gateway */}
          <div className="cc-settings-section">
            <div className="cc-row-between">
              <span className="cc-label">
                {ar ? (
                  <>
                    موصّلات <bdi>MCP</bdi> المتصلة{" "}
                    <span className="cc-ltr-num">({caps?.connectors.length ?? 0})</span>
                  </>
                ) : (
                  `Connected MCP Connectors (${caps?.connectors.length ?? 0})`
                )}
              </span>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary cc-settings-action-btn"
                aria-expanded={catalogOpen}
                onClick={() => setCatalogOpen((prev) => !prev)}
              >
                {ar ? "+ ربط موصّل MCP" : "+ Connect MCP"}
              </button>
            </div>

            {(caps?.connectors ?? []).length > 0 ? (
              <div className="cc-mcp-list">
                {(caps?.connectors ?? []).map((conn) => (
                  <div key={conn.id} className="cc-mcp-card">
                    <div className="cc-mcp-copy">
                      <div className="cc-chip-row">
                        <strong className="cc-item-title">{conn.name}</strong>
                        <span
                          className={`cc-meta-chip ${conn.status === "connected" ? "cc-cap-ok" : ""}`}
                        >
                          {conn.status}
                        </span>
                        <span className="cc-meta-chip cc-ltr-num">
                          {ar ? `${conn.toolCount} أداة` : `${conn.toolCount} tools`}
                        </span>
                      </div>
                      {conn.lastError ? <span className="cc-muted">{conn.lastError}</span> : null}
                    </div>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-settings-action-btn"
                      disabled={busy}
                      onClick={() => void handleRefreshMcp(conn.name)}
                    >
                      {ar ? "تحديث" : "Refresh"}
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="cc-muted">
                {ar ? "لا توجد موصّلات MCP متصلة حالياً." : "No MCP connectors connected yet."}
              </p>
            )}

            {catalogOpen ? (
              <div className="cc-mcp-catalog">
                {availableCatalog.length > 0 ? (
                  <input
                    type="search"
                    className="cc-input"
                    dir={resolveTextDir(catalogQuery, locale)}
                    aria-label={ar ? "ابحث في موصّلات MCP" : "Search MCP connectors"}
                    placeholder={ar ? "ابحث في كتالوج موصّلات MCP..." : "Search MCP catalog..."}
                    value={catalogQuery}
                    onChange={(e) => setCatalogQuery(e.target.value)}
                  />
                ) : null}

                {filteredCatalog.length > 0 ? (
                  <div className="cc-cap-grid">
                    {filteredCatalog.map((entry) => (
                      <div key={entry.slug} className="cc-mcp-catalog-card">
                        <div className="cc-mcp-copy">
                          <strong className="cc-item-title">{entry.label}</strong>
                          <span className="cc-muted">{entry.description}</span>
                        </div>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-primary cc-settings-action-btn"
                          disabled={busy}
                          onClick={() => void handleConnectMcp(entry.slug)}
                        >
                          {ar ? "ربط" : "Connect"}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : availableCatalog.length > 0 ? (
                  <p className="cc-muted">
                    {ar ? "لا توجد نتائج مطابقة لبحثك." : "No matching MCP connectors."}
                  </p>
                ) : null}

                <form
                  className="cc-mcp-custom-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleConnectMcp(customName, customUrl);
                  }}
                >
                  <input
                    type="text"
                    className="cc-input"
                    dir={resolveTextDir(customName, locale)}
                    placeholder={ar ? "اسم الموصّل المخصص" : "Custom MCP name"}
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                  />
                  <input
                    type="text"
                    inputMode="url"
                    className="cc-input cc-grow"
                    dir="ltr"
                    aria-invalid={Boolean(customUrlError)}
                    placeholder="https://example.com/mcp"
                    value={customUrl}
                    onChange={(e) => {
                      setCustomUrl(e.target.value);
                      if (customUrlError) setCustomUrlError(null);
                    }}
                  />
                  <button
                    type="submit"
                    className="cc-btn cc-btn-sm cc-btn-primary cc-settings-action-btn"
                    disabled={busy || !customName.trim() || !customUrl.trim()}
                  >
                    {ar ? "إضافة وربط" : "Add & Connect"}
                  </button>
                </form>
                {customUrlError ? (
                  <p className="cc-text-danger" role="alert">
                    {customUrlError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Phone Push Relay Settings (clean pill switches + hour selects — zero mid-typing lock!) */}
      {showAlerts ? (
        <section className="cc-cap-hub" aria-label={ar ? "إشعارات الجوال الفورية" : "Mobile Phone Push Alerts"}>
          <div className="cc-row-between">
            <div className="cc-cap-head-copy">
              <h3 className="cc-section-title">
                {ar ? "إشعارات الجوال الفورية (Phone Push)" : "Mobile Phone Push Alerts"}
              </h3>
              <p className="cc-muted">
                {ar
                  ? "تنبيهات لحظية للأمور العاجلة فقط مع ساعات هدوء مريحة ليلاً."
                  : "Instant alerts for urgent items only with quiet hours overnight."}
              </p>
            </div>
            <label className="cc-switch" aria-label={ar ? "تفعيل إشعارات الجوال" : "Enable phone push"}>
              <input
                type="checkbox"
                role="switch"
                className="cc-switch-input"
                checked={pushPrefs.enabled}
                disabled={Boolean(pendingPushKeys.enabled)}
                onChange={(e) => void updatePush({ enabled: e.target.checked })}
              />
              <span className="cc-switch-track" aria-hidden="true">
                <span className="cc-switch-thumb" />
              </span>
            </label>
          </div>

          <div className="cc-switch-list">
            {PHONE_PUSH_EVENTS.map((ev) => (
              <PillSwitchRow
                key={ev.key}
                checked={pushPrefs[ev.key]}
                disabled={!pushPrefs.enabled || Boolean(pendingPushKeys[ev.key])}
                label={ar ? ev.ar : ev.en}
                onChange={(next) => void updatePush({ [ev.key]: next })}
              />
            ))}
            <PillSwitchRow
              checked={pushPrefs.onMorningHandover !== false}
              disabled={!pushPrefs.enabled || Boolean(pendingPushKeys.onMorningHandover)}
              label={ar ? "تقرير الصباح المجمّع" : "Morning Handover summary"}
              onChange={(next) => void updatePush({ onMorningHandover: next })}
            />
          </div>

          <div className="cc-settings-section">
            <PillSwitchRow
              checked={Boolean(pushPrefs.quietHoursEnabled)}
              disabled={!pushPrefs.enabled || Boolean(pendingPushKeys.quietHoursEnabled)}
              label={ar ? "ساعات الهدوء ليلاً" : "Quiet Hours"}
              hint={
                ar
                  ? "يكتم الإشعارات غير الحرجة حتى موعد تقرير الصباح"
                  : "Mutes routine alerts overnight until morning handover"
              }
              onChange={(next) => void updatePush({ quietHoursEnabled: next })}
            />
            <div className="cc-quiet-hours-row">
              <label className="cc-field-inline">
                <span className="cc-muted">{ar ? "من الساعة" : "From"}</span>
                <select
                  className="cc-select cc-hour-select cc-ltr-num"
                  aria-label={ar ? "بداية ساعات الهدوء" : "Quiet hours start"}
                  disabled={!pushPrefs.enabled || !pushPrefs.quietHoursEnabled || Boolean(pendingPushKeys.quietStartHour)}
                  value={pushPrefs.quietStartHour ?? 23}
                  onChange={(e) => void updatePush({ quietStartHour: Number(e.target.value) })}
                >
                  {HOUR_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="cc-field-inline">
                <span className="cc-muted">{ar ? "إلى الساعة" : "To"}</span>
                <select
                  className="cc-select cc-hour-select cc-ltr-num"
                  aria-label={ar ? "نهاية ساعات الهدوء" : "Quiet hours end"}
                  disabled={!pushPrefs.enabled || !pushPrefs.quietHoursEnabled || Boolean(pendingPushKeys.quietEndHour)}
                  value={pushPrefs.quietEndHour ?? 7}
                  onChange={(e) => void updatePush({ quietEndHour: Number(e.target.value) })}
                >
                  {HOUR_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
        </section>
      ) : null}

      {/* FinOps Daily Budget & Scheduled QA (Per Project) */}
      {showBudget && project ? (
        <section className="cc-cap-hub" aria-label={ar ? "ميزانية الاستهلاك والفحص الدوري" : "Budget & Scheduled QA"}>
          <div className="cc-row-between">
            <div className="cc-cap-head-copy">
              <h3 className="cc-section-title">
                {ar
                  ? `ميزانية الاستهلاك والفحص الدوري — ${project.name}`
                  : `Budget & Scheduled QA — ${project.name}`}
              </h3>
              <p className="cc-muted">
                {ar
                  ? "اترك الحقل فارغاً أو 0 لاستخدام غير محدود."
                  : "Leave blank or enter 0 for unlimited daily tokens."}
              </p>
            </div>
            {budgetDirty ? (
              <span className="cc-override-badge cc-override-badge-active">
                {ar ? "تغييرات غير محفوظة" : "Unsaved changes"}
              </span>
            ) : null}
          </div>

          <div className="cc-budget-form">
            <label className="cc-field-inline">
              <span className="cc-muted">{ar ? "حد الرموز اليومي" : "Daily token limit"}</span>
              <input
                type="number"
                className="cc-input cc-ltr-num cc-settings-action-btn"
                min={0}
                step={10000}
                placeholder={ar ? "بلا حد" : "Unlimited"}
                value={dailyLimitDraft}
                onChange={(e) => {
                  setBudgetEdited(true);
                  setDailyLimitDraft(e.target.value);
                }}
              />
            </label>
            <label className="cc-field-inline">
              <span className="cc-muted">{ar ? "تنبيه ناعم (%)" : "Soft alert (%)"}</span>
              <input
                type="number"
                className="cc-input cc-ltr-num cc-settings-action-btn"
                min={10}
                max={99}
                value={softPctDraft}
                onChange={(e) => {
                  setBudgetEdited(true);
                  setSoftPctDraft(e.target.value);
                }}
              />
            </label>
            <label className="cc-field-inline">
              <span className="cc-muted">{ar ? "فحص QA دوري" : "Scheduled QA"}</span>
              <select
                className="cc-select cc-settings-action-btn"
                value={String(qaHoursDraft)}
                onChange={(e) => {
                  setBudgetEdited(true);
                  setQaHoursDraft(Number(e.target.value));
                }}
              >
                <option value="0">{ar ? "متوقف" : "Off"}</option>
                <option value="2">{ar ? "كل 2 ساعة" : "Every 2h"}</option>
                <option value="6">{ar ? "كل 6 ساعات" : "Every 6h"}</option>
                <option value="12">{ar ? "كل 12 ساعة" : "Every 12h"}</option>
                <option value="24">{ar ? "كل 24 ساعة" : "Every 24h"}</option>
              </select>
            </label>
          </div>

          <PillSwitchRow
            checked={hardPauseDraft}
            label={ar ? "إيقاف تلقائي عند 100%" : "Auto-pause at 100%"}
            hint={
              ar
                ? "يوقف التشغيل التلقائي لهذا المشروع إذا وصل للحد اليومي"
                : "Pauses autonomous runs when the daily token cap is reached"
            }
            onChange={(next) => {
              setBudgetEdited(true);
              setHardPauseDraft(next);
            }}
          />

          <div className="cc-row-actions">
            <button
              type="button"
              className="cc-btn cc-btn-primary cc-settings-action-btn"
              disabled={busy}
              onClick={() => void saveBudgetAndQa()}
            >
              {ar ? "حفظ السياسة" : "Save policy"}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
