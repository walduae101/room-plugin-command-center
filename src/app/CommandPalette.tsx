import { useEffect, useMemo, useRef, useState } from "react";
import {
  computeProjectProgress,
  detectFirstWordDir,
  type BoardLocale,
  type BoardSnapshot,
  type ProjectProfile,
} from "../shared/ui-model";
import { ModalPortal } from "./ModalPortal";

export type CommandPaletteItem = {
  id: string;
  group: "actions" | "projects" | "pending" | "tasks";
  title: string;
  subtitle?: string;
  badge?: string;
  keywords: string;
  onSelect: () => void;
};

type CommandPaletteProps = {
  open: boolean;
  onClose: () => void;
  snapshot: BoardSnapshot;
  visibleProjects: readonly ProjectProfile[];
  locale: BoardLocale;
  onSelectProject: (projectId: string | null, tab?: "focus" | "plan") => void;
  onOpenExecutiveGm: () => void;
  onOpenProjectGm: (projectId: string) => void;
  onOpenSettings: () => void;
  onOpenGithubImport: () => void;
  onToggleLocale: () => void;
  onRefresh: () => void;
  onRunPreflight: () => void;
};

/**
 * Global Mission Control Command Palette (`Ctrl+K` / `Cmd+K`).
 * Zero-zod, Portal-mounted, keyboard-navigable, auto first-word RTL/LTR input.
 */
export function CommandPalette({
  open,
  onClose,
  snapshot,
  visibleProjects,
  locale,
  onSelectProject,
  onOpenExecutiveGm,
  onOpenProjectGm,
  onOpenSettings,
  onOpenGithubImport,
  onToggleLocale,
  onRefresh,
  onRunPreflight,
}: CommandPaletteProps) {
  const ar = locale === "ar";
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIdx(0);
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = [
      {
        id: "act_exec_gm",
        group: "actions",
        title: ar ? "فتح غرفة Executive GM الذهبية" : "Open Golden Executive GM",
        subtitle: ar ? "رؤية المحفظة الكاملة والمتابعات الحية" : "Full portfolio overview & live follow-ups",
        badge: "GM",
        keywords: "gm executive boss golden مدير تنفيذي",
        onSelect: () => {
          onClose();
          onOpenExecutiveGm();
        },
      },
      {
        id: "act_all_projects",
        group: "actions",
        title: ar ? "عرض جميع المشاريع" : "View all projects",
        subtitle: `${visibleProjects.length}`,
        keywords: "all projects portfolio مشاريع الكل",
        onSelect: () => {
          onClose();
          onSelectProject(null, "focus");
        },
      },
      {
        id: "act_preflight",
        group: "actions",
        title: ar ? "فحص ما قبل الإقلاع (Pre-Flight Doctor)" : "Run Pre-Flight Flight Check",
        subtitle: ar ? "المزوّدون، Git، تعارضات ownedPaths، الكاش" : "Providers, Git, ownedPaths conflicts, cache",
        badge: "Doctor",
        keywords: "preflight doctor health heal فحص صحة",
        onSelect: () => {
          onClose();
          onRunPreflight();
        },
      },
      {
        id: "act_settings",
        group: "actions",
        title: ar ? "فتح الإعدادات" : "Open Settings Studio",
        keywords: "settings config models capabilities إعدادات نماذج",
        onSelect: () => {
          onClose();
          onOpenSettings();
        },
      },
      {
        id: "act_github",
        group: "actions",
        title: ar ? "استيراد مستودع من GitHub" : "Import GitHub Repository",
        keywords: "github import repo clone استيراد مستودع",
        onSelect: () => {
          onClose();
          onOpenGithubImport();
        },
      },
      {
        id: "act_lang",
        group: "actions",
        title: ar ? "التبديل إلى English (LTR)" : "Switch to العربية (RTL)",
        keywords: "language arabic english rtl ltr لغة عربي إنجليزي",
        onSelect: () => {
          onClose();
          onToggleLocale();
        },
      },
      {
        id: "act_refresh",
        group: "actions",
        title: ar ? "تحديث اللوحة الآن" : "Refresh Board Now",
        keywords: "refresh sync reload تحديث مزامنة",
        onSelect: () => {
          onClose();
          onRefresh();
        },
      },
    ];

    for (const p of visibleProjects) {
      const prog = computeProjectProgress(p.projectId, snapshot.tasks, snapshot.subtasks);
      items.push({
        id: `proj_${p.projectId}`,
        group: "projects",
        title: p.name,
        subtitle: p.ultimateGoal?.trim()
          ? p.ultimateGoal.trim().slice(0, 72)
          : ar
            ? "بلا هدف محدد بعد"
            : "No goal set yet",
        badge: `${prog.verifiedPct}%`,
        keywords: `${p.name} ${p.projectId} ${p.ultimateGoal ?? ""}`,
        onSelect: () => {
          onClose();
          onSelectProject(p.projectId, "plan");
        },
      });
      items.push({
        id: `proj_gm_${p.projectId}`,
        group: "projects",
        title: ar ? `محادثة GM — ${p.name}` : `GM Chat — ${p.name}`,
        subtitle: ar ? "فتح محادثة مدير المشروع" : "Open project GM thread",
        badge: "GM",
        keywords: `gm chat ${p.name} محادثة مدير`,
        onSelect: () => {
          onClose();
          onOpenProjectGm(p.projectId);
        },
      });
    }

    for (const d of snapshot.decisions.filter((x) => x.status === "open").slice(0, 10)) {
      items.push({
        id: `dec_${d.id}`,
        group: "pending",
        title: d.prompt,
        subtitle: ar ? "قرار بانتظارك" : "Open decision",
        badge: ar ? "قرار" : "Decision",
        keywords: d.prompt,
        onSelect: () => {
          onClose();
          onSelectProject(d.projectId, "focus");
        },
      });
    }

    for (const e of snapshot.escalations.filter((x) => x.level === "human").slice(0, 10)) {
      items.push({
        id: `esc_${e.id}`,
        group: "pending",
        title: e.plainSummary || e.obstacleSummary,
        subtitle: ar ? "تصعيد يحتاج قرارك" : "Escalation needing owner",
        badge: "L3",
        keywords: `${e.plainSummary} ${e.obstacleSummary}`,
        onSelect: () => {
          onClose();
          onSelectProject(e.projectId, "focus");
        },
      });
    }

    const activeTasks = snapshot.tasks
      .filter((t) => t.stage === "doing" || t.stage === "review" || t.stage === "blocked")
      .slice(0, 24);
    for (const t of activeTasks) {
      items.push({
        id: `task_${t.id}`,
        group: "tasks",
        title: t.title,
        subtitle: snapshot.projects.find((p) => p.projectId === t.projectId)?.name ?? "",
        badge: t.stage,
        keywords: `${t.title} ${t.stage}`,
        onSelect: () => {
          onClose();
          onSelectProject(t.projectId, "plan");
        },
      });
    }

    return items;
  }, [
    ar,
    snapshot.decisions,
    snapshot.escalations,
    snapshot.projects,
    snapshot.subtasks,
    snapshot.tasks,
    visibleProjects,
    onClose,
    onOpenExecutiveGm,
    onOpenGithubImport,
    onOpenProjectGm,
    onOpenSettings,
    onRefresh,
    onRunPreflight,
    onSelectProject,
    onToggleLocale,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems.slice(0, 16);
    const terms = q.split(/\s+/).filter(Boolean);
    return allItems
      .filter((item) => {
        const hay = `${item.title} ${item.subtitle ?? ""} ${item.keywords}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 20);
  }, [allItems, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((i) => (i + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Enter" && filtered[activeIdx]) {
      e.preventDefault();
      filtered[activeIdx]!.onSelect();
    }
  };

  const groupLabel = (g: CommandPaletteItem["group"]) => {
    if (g === "actions") return ar ? "إجراءات سريعة" : "Quick Actions";
    if (g === "projects") return ar ? "المشاريع" : "Projects";
    if (g === "pending") return ar ? "بانتظارك" : "Needs You";
    return ar ? "المهام النشطة" : "Active Tasks";
  };

  return (
    <ModalPortal open={open} onClose={onClose}>
      <div
        className="cc-modal-backdrop cc-palette-backdrop"
        onClick={onClose}
      >
        <div
          className="cc-modal-dialog cc-palette-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={ar ? "لوحة الأوامر السريعة" : "Command Palette"}
          dir={ar ? "rtl" : "ltr"}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="cc-palette-input-row">
            <input
              ref={inputRef}
              type="search"
              className="cc-palette-input"
              dir={detectFirstWordDir(query, ar ? "rtl" : "ltr")}
              placeholder={
                ar
                  ? "ابحث عن مشروع أو مهمة أو إجراء... (Ctrl+K)"
                  : "Jump to a project, task, or command... (Ctrl+K)"
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={onClose}
            >
              Esc
            </button>
          </div>

          <div className="cc-palette-list" role="listbox">
            {filtered.length === 0 ? (
              <p className="cc-palette-empty">
                {ar ? "لا توجد نتائج مطابقة." : "No matching commands or items."}
              </p>
            ) : (
              filtered.map((item, idx) => {
                const showGroup = idx === 0 || filtered[idx - 1]!.group !== item.group;
                const active = idx === activeIdx;
                return (
                  <div key={item.id}>
                    {showGroup ? (
                      <div className="cc-palette-group-label">{groupLabel(item.group)}</div>
                    ) : null}
                    <button
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`cc-palette-item${active ? " cc-palette-item-active" : ""}`}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={item.onSelect}
                    >
                      <div className="cc-palette-item-text">
                        <span className="cc-palette-item-title" dir={detectFirstWordDir(item.title, ar ? "rtl" : "ltr")}>
                          {item.title}
                        </span>
                        {item.subtitle ? (
                          <span className="cc-palette-item-sub" dir="auto">
                            {item.subtitle}
                          </span>
                        ) : null}
                      </div>
                      {item.badge ? (
                        <span className="cc-meta-chip cc-ltr-num">{item.badge}</span>
                      ) : null}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="cc-palette-footer" aria-hidden="true">
            <span>{ar ? "↑↓ للتنقل" : "↑↓ navigate"}</span>
            <span>{ar ? "↵ للفتح" : "↵ open"}</span>
            <span>{ar ? "Esc للإغلاق" : "Esc close"}</span>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
