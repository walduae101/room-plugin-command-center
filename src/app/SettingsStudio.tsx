import { useEffect, useMemo, useRef, useState } from "react";
import {
  resolveTextDir,
  type BoardSnapshot,
  type ProjectProfile,
} from "../shared/ui-model";
import { CapabilitiesHub } from "./CapabilitiesHub";
import { PreFlightCard } from "./PreFlightCard";
import { ProjectAvatar } from "./ProjectAvatar";
import { RosterAndDecisions } from "./RosterAndDecisions";

export type SettingsSectionId = "projects" | "defaults" | "capabilities" | "taste";

type SettingsStudioProps = {
  snapshot: BoardSnapshot;
  selectedProject: ProjectProfile | null;
  visibleProjects: readonly ProjectProfile[];
  selectedProjectId: string | null;
  locale: "ar" | "en";
  onChangeLocale: (next: "ar" | "en") => void;
};

type SearchEntry = {
  id: string;
  section: SettingsSectionId;
  ar: string;
  en: string;
  keywords: string;
};

const SEARCH_ENTRIES: readonly SearchEntry[] = [
  {
    id: "smart_harness",
    section: "defaults",
    ar: "المُنسّق الذكي وتوفير التوكنات واستثمار الفائض",
    en: "Smart AI Harness, token saver & surplus redemption",
    keywords: "smart harness token saver quota balance reset redeem surplus توفير توكنات منسق ذكي رصيد فائض",
  },
  {
    id: "multi_accounts",
    section: "defaults",
    ar: "تعدد الحسابات لنفس المزوّد (accounts.use)",
    en: "Multi-account rotation per provider",
    keywords: "accounts multi account rotate switch حسابات تعدد تبديل حساب",
  },
  {
    id: "uncensored_fallback",
    section: "defaults",
    ar: "تبديل رفض الأمان إلى Cloudroom Uncensored",
    en: "Safety refusal fallback & Uncensored models",
    keywords: "safety refusal policy uncensored fallback رفض أمان سياسة",
  },
  {
    id: "all_projects_gm_default",
    section: "defaults",
    ar: "افتراضي جميع مديري المشاريع (All Projects' GM)",
    en: "All Projects' GM default model",
    keywords: "all projects gm default مديري المشاريع افتراضي",
  },
  {
    id: "lang",
    section: "defaults",
    ar: "لغة الواجهة (العربية / English)",
    en: "Interface language (Arabic / English)",
    keywords: "language locale arabic english rtl ltr لغة عربي إنجليزي",
  },
  {
    id: "project_gm",
    section: "projects",
    ar: "مدير المشروع (Project GM)",
    en: "Project GM model",
    keywords: "project gm manager model مدير المشروع نموذج",
  },
  {
    id: "project_team",
    section: "projects",
    ar: "فريق المشروع المخصّص والوكلاء المتقاعدون",
    en: "Dedicated project team & retired agents",
    keywords: "project team hire retire custom pool فريق المشروع وكيل متقاعد مخصص",
  },
  {
    id: "project_overrides",
    section: "projects",
    ar: "تخصيص نماذج الوكلاء للمشروع",
    en: "Per-project agent overrides",
    keywords: "override copy reset project models تخصيص نسخ إعادة",
  },
  {
    id: "budget_qa",
    section: "projects",
    ar: "ميزانية الرموز اليومية والفحص الدوري QA",
    en: "Daily token budget & scheduled QA",
    keywords: "budget tokens limit qa schedule ميزانية رموز فحص دوري",
  },
  {
    id: "exec_gm",
    section: "defaults",
    ar: "نموذج المدير العام التنفيذي (Executive GM)",
    en: "Executive GM default model",
    keywords: "executive gm boss default model المدير التنفيذي افتراضي",
  },
  {
    id: "global_seats",
    section: "defaults",
    ar: "النماذج الافتراضية للوكلاء العامّين",
    en: "Global default agent model pools",
    keywords: "global seats default pool add agent وكلاء عامين نماذج افتراضية إضافة وكيل",
  },
  {
    id: "cap_presets",
    section: "capabilities",
    ar: "أنماط القدرات الجاهزة (محافظ / متوازن / استقلالية قصوى)",
    en: "Capability presets (Safe / Balanced / Max Autonomy)",
    keywords: "preset balanced conservative max autonomy نمط متوازن محافظ استقلالية",
  },
  {
    id: "browser_cu",
    section: "capabilities",
    ar: "المتصفح المدمج وComputer Use والطرفيات",
    en: "Built-in browser, Computer Use & PTY terminals",
    keywords: "browser harness computer use pty terminal متصفح سطح المكتب طرفية",
  },
  {
    id: "mcp",
    section: "capabilities",
    ar: "موصّلات MCP والكتالوج",
    en: "MCP connectors & catalog",
    keywords: "mcp connector oauth url tool موصلات كتالوج ربط",
  },
  {
    id: "auto_rules",
    section: "capabilities",
    ar: "الموافقة الآلية والإصلاح الذاتي والنشر التجريبي",
    en: "Auto-approval, self-healing & staging deploys",
    keywords: "auto approve self heal staging preview موافقة آلية إصلاح ذاتي نشر تجريبي",
  },
  {
    id: "phone_push",
    section: "taste",
    ar: "إشعارات الجوال الفورية وساعات الهدوء",
    en: "Phone push alerts & Quiet Hours",
    keywords: "phone push mobile notification quiet hours إشعارات جوال ساعات هدوء",
  },
  {
    id: "sounds",
    section: "taste",
    ar: "أصوات مركز القيادة ومستوى الصوت",
    en: "Command Center sounds & volume",
    keywords: "sound audio volume chime test صوت أصوات نغمة مستوى",
  },
  {
    id: "escalation_research",
    section: "taste",
    ar: "تحضير أفضل 3 حلول تلقائياً للتصعيد",
    en: "Auto-research top 3 escalation solutions",
    keywords: "escalation research top 3 تصعيد حلول بحث",
  },
  {
    id: "taste_traits",
    section: "taste",
    ar: "تفضيلات الذوق الفعّالة والوسوم",
    en: "Active taste preferences & traits",
    keywords: "taste design trait prune ذوق تفضيل تصميم وسوم",
  },
];

function SectionIcon({ id }: { id: SettingsSectionId }) {
  const props = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (id === "projects") {
    return (
      <svg {...props}>
        <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      </svg>
    );
  }
  if (id === "defaults") {
    return (
      <svg {...props}>
        <rect x="4" y="4" width="16" height="16" rx="3" />
        <rect x="9" y="9" width="6" height="6" rx="1" />
        <path d="M9 1v3M15 1v3M9 20v3M15 20v3M1 9h3M1 15h3M20 9h3M20 15h3" />
      </svg>
    );
  }
  if (id === "capabilities") {
    return (
      <svg {...props}>
        <path d="M12 3 5 6v5.5c0 4.5 3 8.4 7 9.5 4-1.1 7-5 7-9.5V6l-7-3Z" />
        <path d="m9.5 12 1.8 1.8 3.2-3.6" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

/**
 * Unified, calm & adorable Settings Studio (Decision 1.a + 2.a).
 * - Single clean header with instant scope badge & language pill
 * - 4-section sidebar with instant live search quick-jump (collapses cleanly on phones)
 * - Zero nested card walls, strict 8/16/24px spacing, >= 48px touch targets, Western 0-9
 */
export function SettingsStudio({
  snapshot,
  selectedProject,
  visibleProjects,
  selectedProjectId,
  locale,
  onChangeLocale,
}: SettingsStudioProps) {
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(
    selectedProjectId ? "projects" : "defaults",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const userChoseTabRef = useRef(false);

  useEffect(() => {
    if (!userChoseTabRef.current) {
      setActiveSection(selectedProjectId ? "projects" : "defaults");
    }
  }, [selectedProjectId]);

  const selectSection = (section: SettingsSectionId) => {
    userChoseTabRef.current = true;
    setActiveSection(section);
  };

  const globalSeatsCount = useMemo(
    () =>
      snapshot.seats.filter(
        (s) => !s.archived && !s.isGm && s.scope !== "project" && s.lifecycleStatus !== "retired",
      ).length,
    [snapshot.seats],
  );

  const projectOverrideCount = useMemo(() => {
    const pid = selectedProjectId ?? visibleProjects[0]?.projectId ?? null;
    if (!pid) return 0;
    return snapshot.projectSeatOverrides.filter(
      (ov) => ov.projectId === pid && ov.modelMode !== "inherit",
    ).length;
  }, [snapshot.projectSeatOverrides, selectedProjectId, visibleProjects]);

  const positiveTasteCount = useMemo(
    () => snapshot.tasteProfile.filter((t) => t.weight > 0).length,
    [snapshot.tasteProfile],
  );

  const mcpConnectedCount = snapshot.capabilities?.connectors.length ?? 0;

  const sections: ReadonlyArray<{
    id: SettingsSectionId;
    label: string;
    hint: string;
    badge: number;
  }> = [
    {
      id: "projects",
      label: ar ? "تخصيص المشاريع" : "Project overrides",
      hint: ar ? "الوكلاء، GM، الميزانية" : "Team, GM & budget",
      badge: projectOverrideCount,
    },
    {
      id: "defaults",
      label: ar ? "النماذج الافتراضية" : "Default models",
      hint: ar ? "المدير العام والوكلاء" : "Executive GM & seats",
      badge: globalSeatsCount,
    },
    {
      id: "capabilities",
      label: ar ? "القدرات وموصّلات MCP" : "Capabilities & MCP",
      hint: ar ? "أنماط جاهزة وأدوات" : "Presets & connectors",
      badge: mcpConnectedCount,
    },
    {
      id: "taste",
      label: ar ? "الذوق والأتمتة" : "Taste & automation",
      hint: ar ? "الأصوات، الجوال، الذوق" : "Sounds, push & traits",
      badge: positiveTasteCount,
    },
  ];

  const searchHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return SEARCH_ENTRIES.filter(
      (entry) =>
        entry.ar.toLowerCase().includes(q) ||
        entry.en.toLowerCase().includes(q) ||
        entry.keywords.toLowerCase().includes(q),
    );
  }, [searchQuery]);

  const sectionLabelById = new Map(sections.map((s) => [s.id, s.label]));

  return (
    <section
      className="cc-settings-studio"
      dir={dir}
      aria-label={ar ? "استوديو الإعدادات" : "Settings Studio"}
    >
      {/* Unified cozy header with instant language pill */}
      <header className="cc-settings-header">
        <div className="cc-settings-header-copy">
          <h2 className="cc-settings-title">{ar ? "الإعدادات" : "Settings"}</h2>
          <div className="cc-chip-row">
            {selectedProject ? (
              <span className="cc-meta-chip cc-settings-scope-chip">
                <ProjectAvatar
                  projectId={selectedProject.projectId}
                  name={selectedProject.name}
                  size="xs"
                />
                <bdi dir="auto">{selectedProject.name}</bdi>
              </span>
            ) : (
              <span className="cc-meta-chip">
                {ar ? "إعدادات عامة — جميع المشاريع" : "Global — All Projects"}
              </span>
            )}
          </div>
        </div>

        <div
          className="cc-settings-lang-pills"
          role="group"
          aria-label={ar ? "اختيار اللغة" : "Language"}
        >
          <button
            type="button"
            className="cc-btn cc-settings-lang-btn"
            aria-pressed={!ar}
            onClick={() => onChangeLocale("en")}
          >
            English (LTR)
          </button>
          <button
            type="button"
            className="cc-btn cc-settings-lang-btn"
            aria-pressed={ar}
            onClick={() => onChangeLocale("ar")}
          >
            العربية (RTL)
          </button>
        </div>
      </header>

      <div className="cc-settings-body">
        {/* Sidebar Navigation + Instant Search */}
        <aside className="cc-settings-sidebar">
          <div className="cc-settings-search-wrap">
            <input
              type="search"
              className="cc-input cc-settings-search"
              dir={resolveTextDir(searchQuery, locale)}
              aria-label={ar ? "ابحث في الإعدادات" : "Search settings"}
              placeholder={ar ? "ابحث في الإعدادات..." : "Search settings..."}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                className="cc-settings-search-clear"
                aria-label={ar ? "مسح البحث" : "Clear search"}
                onClick={() => setSearchQuery("")}
              >
                ×
              </button>
            ) : null}
          </div>

          <nav
            className="cc-settings-nav"
            role="tablist"
            aria-label={ar ? "أقسام الإعدادات" : "Settings sections"}
          >
            {sections.map((sec) => {
              const selected = activeSection === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  role="tab"
                  className={`cc-settings-nav-btn${selected ? " cc-settings-nav-btn-active" : ""}`}
                  aria-label={sec.label}
                  aria-selected={selected}
                  onClick={() => selectSection(sec.id)}
                >
                  <span className="cc-settings-nav-icon" aria-hidden="true">
                    <SectionIcon id={sec.id} />
                  </span>
                  <span className="cc-settings-nav-text">
                    <span className="cc-settings-nav-label">{sec.label}</span>
                    <span className="cc-settings-nav-hint" aria-hidden="true">
                      {sec.hint}
                    </span>
                  </span>
                  {sec.badge > 0 ? (
                    <span
                      className="cc-meta-chip cc-ltr-num cc-settings-nav-badge"
                      aria-hidden="true"
                    >
                      {sec.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Airy Focused Content Area */}
        <div className="cc-settings-content">
          {searchQuery.trim() ? (
            <div className="cc-settings-search-results" role="region" aria-label={ar ? "نتائج البحث" : "Search results"}>
              <span className="cc-label">
                {ar
                  ? `نتائج البحث (${searchHits.length})`
                  : `Search results (${searchHits.length})`}
              </span>
              {searchHits.length === 0 ? (
                <p className="cc-muted">
                  {ar ? "لم نجد إعداداً مطابقاً لهذا البحث." : "No settings match that query."}
                </p>
              ) : (
                <div className="cc-settings-results-list">
                  {searchHits.map((hit) => (
                    <button
                      key={hit.id}
                      type="button"
                      className="cc-settings-result-item"
                      onClick={() => {
                        selectSection(hit.section);
                        setSearchQuery("");
                        setTimeout(() => {
                          const targetEl = document.querySelector(`[data-settings-anchor="${hit.section}"]`) ??
                            document.querySelector(".cc-settings-content");
                          targetEl?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                        }, 80);
                      }}
                    >
                      <span className="cc-item-title">{ar ? hit.ar : hit.en}</span>
                      <span className="cc-meta-chip">{sectionLabelById.get(hit.section)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {activeSection === "projects" ? (
            <div className="cc-settings-stack">
              <div className="cc-cap-hub">
                <RosterAndDecisions
                  seats={snapshot.seats}
                  projectSeatOverrides={snapshot.projectSeatOverrides}
                  tasteProfile={snapshot.tasteProfile}
                  projects={visibleProjects}
                  selectedProjectId={selectedProjectId}
                  providerHealth={snapshot.providerHealth}
                  smartHarnessPolicy={snapshot.smartHarnessPolicy}
                  smartHarnessStats={snapshot.smartHarnessStats}
                  unifiedModelController={snapshot.unifiedModelController}
                  allProjectsGmDefault={snapshot.allProjectsGmDefault}
                  providerTelemetryUpdatedAt={snapshot.providerTelemetryUpdatedAt}
                  locale={locale}
                  onChangeLocale={onChangeLocale}
                  embedded
                  activeSubTab="projects"
                />
              </div>
              <CapabilitiesHub
                project={selectedProject ?? visibleProjects[0] ?? null}
                capabilities={snapshot.capabilities}
                phonePushSettings={snapshot.phonePushSettings}
                locale={locale}
                sections="budget"
              />
            </div>
          ) : null}

          {activeSection === "defaults" ? (
            <div className="cc-cap-hub">
              <PreFlightCard projectId={null} locale={locale} />
              <RosterAndDecisions
                seats={snapshot.seats}
                projectSeatOverrides={snapshot.projectSeatOverrides}
                tasteProfile={snapshot.tasteProfile}
                projects={visibleProjects}
                selectedProjectId={selectedProjectId}
                providerHealth={snapshot.providerHealth}
                smartHarnessPolicy={snapshot.smartHarnessPolicy}
                smartHarnessStats={snapshot.smartHarnessStats}
                unifiedModelController={snapshot.unifiedModelController}
                allProjectsGmDefault={snapshot.allProjectsGmDefault}
                providerTelemetryUpdatedAt={snapshot.providerTelemetryUpdatedAt}
                locale={locale}
                onChangeLocale={onChangeLocale}
                embedded
                activeSubTab="defaults"
              />
            </div>
          ) : null}

          {activeSection === "capabilities" ? (
            <CapabilitiesHub
              project={selectedProject ?? visibleProjects[0] ?? null}
              capabilities={snapshot.capabilities}
              phonePushSettings={snapshot.phonePushSettings}
              locale={locale}
              sections="capabilities"
            />
          ) : null}

          {activeSection === "taste" ? (
            <div className="cc-settings-stack">
              <CapabilitiesHub
                project={selectedProject ?? visibleProjects[0] ?? null}
                capabilities={snapshot.capabilities}
                phonePushSettings={snapshot.phonePushSettings}
                locale={locale}
                sections="alerts"
              />
              <RosterAndDecisions
                seats={snapshot.seats}
                projectSeatOverrides={snapshot.projectSeatOverrides}
                tasteProfile={snapshot.tasteProfile}
                projects={visibleProjects}
                selectedProjectId={selectedProjectId}
                providerHealth={snapshot.providerHealth}
                smartHarnessPolicy={snapshot.smartHarnessPolicy}
                smartHarnessStats={snapshot.smartHarnessStats}
                unifiedModelController={snapshot.unifiedModelController}
                allProjectsGmDefault={snapshot.allProjectsGmDefault}
                providerTelemetryUpdatedAt={snapshot.providerTelemetryUpdatedAt}
                locale={locale}
                onChangeLocale={onChangeLocale}
                embedded
                activeSubTab="taste"
              />
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
