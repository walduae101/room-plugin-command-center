/**
 * Zero-zod, browser + server safe Executive GM portfolio classifier,
 * real-time follow-up generator, and live prompt pulse builder.
 * Strictly uses Western numerals 0-9.
 */

import {
  computeProjectProgress,
  type BoardLocale,
  type BoardSnapshot,
  type ExecutiveCustomFollowUp,
  type ExecutiveFollowUpCategory,
  type ProjectProfile,
} from "./ui-model";

export type ExecutiveFollowUpLens = "smart" | "progress" | "inactive" | "vision";

export type ExecutiveProjectBucketEntry = {
  project: ProjectProfile;
  verifiedPct: number;
  activePct: number;
  doneTasks: number;
  totalTasks: number;
  doingTasks: number;
  reviewTasks: number;
  ownerReviewTasks: number;
  blockedTasks: number;
  openDecisions: number;
  openEscalations: number;
  hasGoal: boolean;
  idleDays: number;
};

export type ExecutivePortfolioSummary = {
  totalProjects: number;
  activeProjects: ExecutiveProjectBucketEntry[];
  needsYouProjects: ExecutiveProjectBucketEntry[];
  completedProjects: ExecutiveProjectBucketEntry[];
  noGoalProjects: ExecutiveProjectBucketEntry[];
  inactiveProjects: ExecutiveProjectBucketEntry[];
  dormantProjects: ExecutiveProjectBucketEntry[];
  totalOpenDecisions: number;
  totalOpenEscalations: number;
  totalOwnerReviews: number;
  totalDoingTasks: number;
  totalBlockedTasks: number;
};

export type ExecutiveFollowUpItem = {
  id: string;
  category: ExecutiveFollowUpCategory;
  title: string;
  subtitle: string;
  prompt: string;
  projectId: string | null;
  projectName: string | null;
  isCustom?: boolean;
  pinned?: boolean;
  badgeText: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function cleanShort(text: string, maxLen = 40): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function buildExecutivePortfolioSummary(
  snapshot: BoardSnapshot,
  projectActivityById?: ReadonlyMap<string, number>,
  now = Date.now(),
): ExecutivePortfolioSummary {
  const visible = snapshot.projects.filter((p) => !p.hidden);
  const activeProjects: ExecutiveProjectBucketEntry[] = [];
  const needsYouProjects: ExecutiveProjectBucketEntry[] = [];
  const completedProjects: ExecutiveProjectBucketEntry[] = [];
  const noGoalProjects: ExecutiveProjectBucketEntry[] = [];
  const inactiveProjects: ExecutiveProjectBucketEntry[] = [];
  const dormantProjects: ExecutiveProjectBucketEntry[] = [];

  let totalOpenDecisions = 0;
  let totalOpenEscalations = 0;
  let totalOwnerReviews = 0;
  let totalDoingTasks = 0;
  let totalBlockedTasks = 0;

  for (const project of visible) {
    const roll = computeProjectProgress(project.projectId, snapshot.tasks, snapshot.subtasks);
    const pTasks = snapshot.tasks.filter((t) => t.projectId === project.projectId);
    const doingTasks = pTasks.filter((t) => t.stage === "doing").length;
    const ownerReviewTasks = pTasks.filter(
      (t) => t.stage === "review" && (t.reviewLane ?? "owner") === "owner",
    ).length;
    const openDecisions = snapshot.decisions.filter(
      (d) => d.status === "open" && d.projectId === project.projectId,
    ).length;
    const openEscalations = snapshot.escalations.filter(
      (e) => e.level === "human" && e.projectId === project.projectId,
    ).length;
    const hasGoal = Boolean(project.ultimateGoal && project.ultimateGoal.trim());
    const lastTs = Math.max(
      project.updatedAt || 0,
      projectActivityById?.get(project.projectId) ?? 0,
    );
    const idleDays = lastTs > 0 ? Math.max(0, Math.floor((now - lastTs) / DAY_MS)) : 0;

    const entry: ExecutiveProjectBucketEntry = {
      project,
      verifiedPct: roll.verifiedPct,
      activePct: roll.activePct,
      doneTasks: roll.doneTasks,
      totalTasks: roll.totalTasks,
      doingTasks,
      reviewTasks: roll.reviewTasks,
      ownerReviewTasks,
      blockedTasks: roll.blockedTasks,
      openDecisions,
      openEscalations,
      hasGoal,
      idleDays,
    };

    totalOpenDecisions += openDecisions;
    totalOpenEscalations += openEscalations;
    totalOwnerReviews += ownerReviewTasks;
    totalDoingTasks += doingTasks;
    totalBlockedTasks += roll.blockedTasks;

    if (openDecisions > 0 || openEscalations > 0 || ownerReviewTasks > 0) {
      needsYouProjects.push(entry);
    }

    if (roll.totalTasks > 0 && roll.doneTasks === roll.totalTasks) {
      completedProjects.push(entry);
    } else if (!hasGoal && roll.totalTasks === 0) {
      noGoalProjects.push(entry);
      dormantProjects.push(entry);
    } else if (
      doingTasks > 0 ||
      roll.reviewTasks > 0 ||
      (!project.pausedByOwner && roll.totalTasks > 0 && roll.doneTasks < roll.totalTasks && idleDays <= 1)
    ) {
      activeProjects.push(entry);
    } else {
      inactiveProjects.push(entry);
      dormantProjects.push(entry);
    }
  }

  activeProjects.sort((a, b) => b.doingTasks - a.doingTasks || b.verifiedPct - a.verifiedPct);
  noGoalProjects.sort((a, b) => b.idleDays - a.idleDays || a.project.name.localeCompare(b.project.name));
  inactiveProjects.sort((a, b) => b.idleDays - a.idleDays || a.project.name.localeCompare(b.project.name));
  dormantProjects.sort((a, b) => b.idleDays - a.idleDays || a.project.name.localeCompare(b.project.name));

  return {
    totalProjects: visible.length,
    activeProjects,
    needsYouProjects,
    completedProjects,
    noGoalProjects,
    inactiveProjects,
    dormantProjects,
    totalOpenDecisions,
    totalOpenEscalations,
    totalOwnerReviews,
    totalDoingTasks,
    totalBlockedTasks,
  };
}

export function buildLiveExecutiveFollowUps(
  snapshot: BoardSnapshot,
  opts: {
    locale: BoardLocale;
    lens: ExecutiveFollowUpLens;
    projectActivityById?: ReadonlyMap<string, number>;
    customFollowUps?: readonly ExecutiveCustomFollowUp[];
    dismissedIds?: ReadonlySet<string>;
    now?: number;
  },
): ExecutiveFollowUpItem[] {
  const ar = opts.locale === "ar";
  const summary = buildExecutivePortfolioSummary(snapshot, opts.projectActivityById, opts.now);
  const dismissed = opts.dismissedIds ?? new Set<string>();
  const customList = (opts.customFollowUps ?? snapshot.executiveCustomFollowUps ?? []).filter(
    (c) => !dismissed.has(`custom_${c.id}`),
  );

  const urgentItems: ExecutiveFollowUpItem[] = [];
  const progressItems: ExecutiveFollowUpItem[] = [];
  const inactiveItems: ExecutiveFollowUpItem[] = [];
  const visionItems: ExecutiveFollowUpItem[] = [];

  // 1. Urgent owner items (disappear instantly once resolved)
  const needsCount =
    summary.totalOpenDecisions + summary.totalOpenEscalations + summary.totalOwnerReviews;
  if (needsCount > 0) {
    const names = summary.needsYouProjects
      .slice(0, 3)
      .map((e) => e.project.name)
      .join(ar ? "، " : ", ");
    urgentItems.push({
      id: "urgent_owner",
      category: "urgent",
      title: ar
        ? `احسم ${needsCount} قراراً أو مراجعة تنتظرك الآن`
        : `Review ${needsCount} pending owner item(s)`,
      subtitle: ar
        ? `في: ${names || "المحفظة"} · قرارات: ${summary.totalOpenDecisions} · تصعيدات: ${summary.totalOpenEscalations}`
        : `In: ${names || "portfolio"} · ${summary.totalOpenDecisions} decisions · ${summary.totalOpenEscalations} escalations`,
      prompt: ar
        ? `اعرض لي بإيجاز غير تقني كل القرارات والتصعيدات والمراجعات المفتوحة الآن (${needsCount}) في المحفظة، مع توصيتك الأفضل لكل بند لنحسمها دفعة واحدة.`
        : `Summarize all ${needsCount} pending owner decisions, escalations, and reviews across the portfolio with your top recommendation for each so we can decide quickly.`,
      projectId: summary.needsYouProjects[0]?.project.projectId ?? null,
      projectName: summary.needsYouProjects[0]?.project.name ?? null,
      badgeText: ar ? "عاجل" : "Urgent",
    });
  }

  // 2. Active momentum & blockers
  if (summary.activeProjects.length > 0) {
    const topDigest = summary.activeProjects
      .slice(0, 3)
      .map((e) => `${e.project.name} ${e.verifiedPct}% (${e.doneTasks}/${e.totalTasks})`)
      .join(" · ");
    progressItems.push({
      id: "progress_pulse",
      category: "progress",
      title: ar
        ? `نبض المشاريع النشطة (${summary.activeProjects.length}) والخطوة التالية`
        : `Active projects pulse (${summary.activeProjects.length}) & next moves`,
      subtitle: topDigest,
      prompt: ar
        ? `أعطني قراءة تنفيذية حية لتقدّم المشاريع النشطة حالياً (${topDigest})، وهل يحتاج أي فريق إعادة توجيه أو دعم إضافي الآن؟`
        : `Give me an executive status read on our active projects (${topDigest}) and flag any team that needs steering or extra capacity right now.`,
      projectId: null,
      projectName: null,
      badgeText: ar ? "تقدّم" : "Progress",
    });
  }

  if (summary.totalBlockedTasks > 0) {
    const blockedNames = summary.activeProjects
      .concat(summary.inactiveProjects)
      .filter((e) => e.blockedTasks > 0)
      .slice(0, 3)
      .map((e) => `${e.project.name} (${e.blockedTasks})`)
      .join(ar ? "، " : ", ");
    progressItems.push({
      id: "progress_blocked",
      category: "progress",
      title: ar
        ? `فكّ العوائق في ${summary.totalBlockedTasks} مهمة متوقفة`
        : `Unblock ${summary.totalBlockedTasks} parked task(s)`,
      subtitle: ar
        ? `المشاريع المتأثرة: ${blockedNames || "غير محددة"}`
        : `Affected: ${blockedNames || "portfolio"}`,
      prompt: ar
        ? `راجع المهام المتوقفة (${summary.totalBlockedTasks}) في ${blockedNames} واقترح ما يمكن حله ذاتياً فوراً وما يحتاج توجيهي فقط بلغة بسيطة.`
        : `Review the ${summary.totalBlockedTasks} blocked tasks across ${blockedNames}. Separate what AI can unblock right now from anything genuinely needing my input.`,
      projectId: null,
      projectName: null,
      badgeText: ar ? "عوائق" : "Blockers",
    });
  }

  for (const act of summary.activeProjects.slice(0, 2)) {
    progressItems.push({
      id: `progress_proj_${act.project.projectId}`,
      category: "progress",
      title: ar
        ? `ما الذي ينقص ${act.project.name} للوصول إلى 100%؟`
        : `What does ${act.project.name} need to hit 100%?`,
      subtitle: ar
        ? `مكتمل ${act.verifiedPct}% (${act.doneTasks}/${act.totalTasks}) · جاري ${act.doingTasks} · متوقف ${act.blockedTasks}`
        : `${act.verifiedPct}% (${act.doneTasks}/${act.totalTasks}) · ${act.doingTasks} active · ${act.blockedTasks} blocked`,
      prompt: ar
        ? `راجع مشروع ${act.project.name} (${act.project.projectId}) وحدد لي أقصر مسار لإغلاق ما تبقى من مهامه بجودة عالية، وما الرؤية المقترحة له بعد الإطلاق.`
        : `Review ${act.project.name} (${act.project.projectId}) and map the shortest high-quality path to finish remaining tasks, plus what comes right after launch.`,
      projectId: act.project.projectId,
      projectName: act.project.name,
      badgeText: ar ? "متابعة" : "Focus",
    });
  }

  // 3. Inactive & No-Goal Coaching
  if (summary.noGoalProjects.length > 0) {
    const sample = summary.noGoalProjects
      .slice(0, 4)
      .map((e) => e.project.name)
      .join(ar ? "، " : ", ");
    inactiveItems.push({
      id: "inactive_portfolio",
      category: "inactive",
      title: ar
        ? `تفعيل المشاريع الخاملة (${summary.noGoalProjects.length} بلا هدف)`
        : `Activate dormant projects (${summary.noGoalProjects.length} without goals)`,
      subtitle: ar ? `منها: ${sample}` : `Including: ${sample}`,
      prompt: ar
        ? `لدينا ${summary.noGoalProjects.length} مشروعاً بلا هدف محدد بعد. استعرض كل المشاريع الخاملة والتي بلا هدف، ورشّح لي أفضل 3 مشاريع للبدء بها الآن مع هدف أولي مقترح ورؤية بعيدة المدى لكل واحد، واسألني أيها أريد تفعيله.`
        : `We have ${summary.noGoalProjects.length} projects with no goal yet. Survey all dormant/goalless projects, recommend the top 3 to activate next with a starter goal and long-term vision for each, and ask which one I want to launch.`,
      projectId: null,
      projectName: null,
      badgeText: ar ? "بلا هدف" : "No goal",
    });
  }

  for (const dorm of summary.dormantProjects.slice(0, 5)) {
    const stateLabel = !dorm.hasGoal
      ? ar
        ? "0 مهام · بلا هدف بعد"
        : "0 tasks · no goal yet"
      : dorm.project.pausedByOwner
        ? ar
          ? `متوقف مؤقتاً · ${dorm.verifiedPct}%`
          : `Paused · ${dorm.verifiedPct}%`
        : ar
          ? `خامل منذ ${dorm.idleDays} يوم · ${dorm.verifiedPct}%`
          : `Idle ${dorm.idleDays}d · ${dorm.verifiedPct}%`;
    inactiveItems.push({
      id: `inactive_proj_${dorm.project.projectId}`,
      category: "inactive",
      title: ar
        ? `استكشف ${dorm.project.name} وضع له هدفاً ورؤية`
        : `Explore ${dorm.project.name} & draft a goal`,
      subtitle: stateLabel,
      prompt: ar
        ? `افحص سجل ووضع مشروع ${dorm.project.name} (${dorm.project.projectId}) باستخدام أدواتك، ثم اقترح عليّ: 1) هدفاً عملياً واضحاً للمرحلة القادمة، 2) رؤية طويلة المدى لمدة 6 أشهر، 3) خيارات سريعة لتوجيهي بما نفعله به الآن.`
        : `Inspect ${dorm.project.name} (${dorm.project.projectId}) using your tools, then propose: 1) a concrete goal for the next milestone, 2) a 6-month long-term vision, and 3) quick choices so I can guide you on what to do next.`,
      projectId: dorm.project.projectId,
      projectName: dorm.project.name,
      badgeText: dorm.hasGoal ? (ar ? "خامل" : "Idle") : ar ? "جديد" : "New",
    });
  }

  // 4. Long-term Vision & Portfolio Strategy
  for (const comp of summary.completedProjects.slice(0, 2)) {
    visionItems.push({
      id: `vision_v2_${comp.project.projectId}`,
      category: "vision",
      title: ar
        ? `${comp.project.name} مكتمل 100% — لنرسم المرحلة الثانية V2`
        : `${comp.project.name} is 100% done — imagine V2`,
      subtitle: ar
        ? `${comp.doneTasks}/${comp.totalTasks} مكتمل · جاهز لتوسيع الرؤية`
        : `${comp.doneTasks}/${comp.totalTasks} complete · ready for V2`,
      prompt: ar
        ? `مشروع ${comp.project.name} (${comp.project.projectId}) وصل إلى 100% إنجاز (${comp.doneTasks}/${comp.totalTasks}). ساعدني أن أتخيّل كيف يصبح بعد 6 إلى 12 شهراً، واقترح عليّ 3 أفكار عالية القيمة للمرحلة الثانية V2 لأختار منها.`
        : `${comp.project.name} (${comp.project.projectId}) hit 100% completion (${comp.doneTasks}/${comp.totalTasks}). Help me imagine where it can go in 6-12 months and propose 3 high-impact V2 directions to choose from.`,
      projectId: comp.project.projectId,
      projectName: comp.project.name,
      badgeText: ar ? "رؤية V2" : "V2 Vision",
    });
  }

  visionItems.push({
    id: `vision_roadmap_${summary.totalProjects}`,
    category: "vision",
    title: ar
      ? `خارطة طريق 90 يوماً لكل مشاريعي (${summary.totalProjects})`
      : `90-day roadmap across all ${summary.totalProjects} projects`,
    subtitle: ar
      ? `نشط ${summary.activeProjects.length} · مكتمل ${summary.completedProjects.length} · خامل/بلا هدف ${summary.dormantProjects.length}`
      : `${summary.activeProjects.length} active · ${summary.completedProjects.length} done · ${summary.dormantProjects.length} dormant`,
    prompt: ar
      ? `ساعدني في بناء رؤية طويلة المدى وخارطة طريق 90 يوماً تشمل كل مشاريعي (${summary.totalProjects}): النشطة (${summary.activeProjects.length}) والمكتملة (${summary.completedProjects.length}) والخاملة أو التي بلا هدف (${summary.dormantProjects.length}). أين نركّز الآن، وأين نرى فرص تكامل أو توسع مستقبلية؟`
      : `Help me build a long-term vision and 90-day roadmap spanning all ${summary.totalProjects} projects (${summary.activeProjects.length} active, ${summary.completedProjects.length} completed, ${summary.dormantProjects.length} dormant/goalless). Where should we focus, and where do cross-project synergies live?`,
    projectId: null,
    projectName: null,
    badgeText: ar ? "استراتيجية" : "Strategy",
  });

  if (summary.noGoalProjects.length >= 4) {
    visionItems.push({
      id: `vision_prune_${summary.noGoalProjects.length}`,
      category: "vision",
      title: ar
        ? "أي المشاريع نطلق، وأيها ندمج أو نؤجّل؟"
        : "Which projects to launch, merge, or park?",
      subtitle: ar
        ? `مراجعة سريعة لـ ${summary.noGoalProjects.length} مشروعاً بلا هدف`
        : `Portfolio triage across ${summary.noGoalProjects.length} goalless repos`,
      prompt: ar
        ? `راجع محفظتي الكاملة خصوصاً المشاريع الـ ${summary.noGoalProjects.length} التي بلا هدف، واقترح تصنيفاً واضحاً: أطلق الآن / طوّر قريباً / ادمج مع مشروع آخر / أرشف مؤقتاً، واسألني لتأكيد رؤيتي.`
        : `Review my portfolio—especially the ${summary.noGoalProjects.length} goalless projects—and propose a clear triage: Launch Now / Next Quarter / Merge / Park, then ask me to confirm my vision.`,
      projectId: null,
      projectName: null,
      badgeText: ar ? "ترتيب أولويات" : "Triage",
    });
  }

  const mappedCustom: ExecutiveFollowUpItem[] = customList.map((c) => ({
    id: `custom_${c.id}`,
    category: c.category,
    title: cleanShort(c.title, 70),
    subtitle: cleanShort(c.prompt, 84),
    prompt: c.prompt,
    projectId: null,
    projectName: null,
    isCustom: true,
    pinned: c.pinned,
    badgeText: ar ? (c.pinned ? "مثبّتة" : "مخصّصة") : c.pinned ? "Pinned" : "Custom",
  }));

  const filterDismissed = (arr: ExecutiveFollowUpItem[]) =>
    arr.filter((item) => !dismissed.has(item.id));

  if (opts.lens === "progress") {
    return [
      ...mappedCustom.filter((c) => c.category === "progress"),
      ...filterDismissed(urgentItems),
      ...filterDismissed(progressItems),
    ].slice(0, 6);
  }
  if (opts.lens === "inactive") {
    return [
      ...mappedCustom.filter((c) => c.category === "inactive"),
      ...filterDismissed(inactiveItems),
    ].slice(0, 6);
  }
  if (opts.lens === "vision") {
    return [
      ...mappedCustom.filter((c) => c.category === "vision"),
      ...filterDismissed(visionItems),
    ].slice(0, 6);
  }

  // "smart" lens: balanced real-time mix across urgent + active + inactive + vision + pinned custom
  const smart: ExecutiveFollowUpItem[] = [];
  const pushUnique = (item: ExecutiveFollowUpItem | undefined) => {
    if (!item || dismissed.has(item.id)) return;
    if (smart.some((x) => x.id === item.id)) return;
    smart.push(item);
  };

  for (const c of mappedCustom.filter((x) => x.pinned).slice(0, 2)) pushUnique(c);
  pushUnique(urgentItems[0]);
  pushUnique(progressItems[0]);
  pushUnique(inactiveItems[0]);
  pushUnique(inactiveItems[1]);
  pushUnique(visionItems[0]);
  pushUnique(visionItems[1]);
  pushUnique(progressItems[1]);

  return smart.slice(0, 5);
}

/**
 * Compact factual portfolio pulse appended server-side when sending Executive GM
 * follow-ups so the agent always reasons against live progress across ALL projects.
 */
export function formatLivePortfolioPulseForPrompt(
  snapshot: BoardSnapshot,
  locale: BoardLocale,
): string {
  const s = buildExecutivePortfolioSummary(snapshot);
  const lines: string[] = [
    locale === "ar"
      ? `[نبض المحفظة الحيّ: ${s.totalProjects} مشروعاً | نشط ${s.activeProjects.length} | مكتمل ${s.completedProjects.length} | بلا هدف ${s.noGoalProjects.length} | خامل ${s.inactiveProjects.length} | قرارات ${s.totalOpenDecisions} | تصعيدات ${s.totalOpenEscalations}]`
      : `[Live Portfolio Pulse: ${s.totalProjects} projects | ${s.activeProjects.length} active | ${s.completedProjects.length} done | ${s.noGoalProjects.length} no-goal | ${s.inactiveProjects.length} inactive | ${s.totalOpenDecisions} decisions | ${s.totalOpenEscalations} escalations]`,
  ];
  const cleanName = (raw: string) => raw.replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  if (s.activeProjects.length > 0) {
    lines.push(
      `Active: ${s.activeProjects.slice(0, 6).map((e) => `${cleanName(e.project.name)} ${e.verifiedPct}% (${e.doneTasks}/${e.totalTasks}, doing=${e.doingTasks}, blk=${e.blockedTasks})`).join(" | ")}`,
    );
  }
  if (s.completedProjects.length > 0) {
    lines.push(`Completed 100%: ${s.completedProjects.map((e) => cleanName(e.project.name)).join(", ")}`);
  }
  if (s.noGoalProjects.length > 0) {
    lines.push(`No goal yet: ${s.noGoalProjects.map((e) => cleanName(e.project.name)).join(", ")}`);
  }
  if (s.inactiveProjects.length > 0) {
    lines.push(
      `Paused/Dormant: ${s.inactiveProjects.map((e) => `${cleanName(e.project.name)}(${e.verifiedPct}%)`).join(", ")}`,
    );
  }
  const joined = lines.join("\n");
  return joined.length > 900 ? `${joined.slice(0, 897)}...` : joined;
}
