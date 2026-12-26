import { useEffect, useState } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRpc,
  type ExperimentalPermissionModePickerProps,
  type ExperimentalProviderModelPickerValue,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import type {
  AgentSeat,
  ModelChoiceEntry,
  PoolStrategy,
  ProjectProfile,
  ProjectSeatOverride,
  TastePreference,
} from "../shared/ui-model";
import { ProjectAgentModelsPanel } from "./ProjectAgentModelsPanel";
import { applySnapshot, setLocalLocale } from "./store";

type RosterAndDecisionsProps = {
  seats: readonly AgentSeat[];
  projectSeatOverrides: readonly ProjectSeatOverride[];
  tasteProfile: readonly TastePreference[];
  projects: readonly ProjectProfile[];
  selectedProjectId: string | null;
  locale: "ar" | "en";
  onChangeLocale?: (next: "ar" | "en") => void;
};

type SettingsSubTab = "defaults" | "projects" | "taste";

function summarizeGlobalSeat(seat: AgentSeat, ar: boolean): string {
  if (seat.modelMode !== "custom") return ar ? "تلقائي (Auto)" : "Auto";
  if (seat.modelPool.length > 0) {
    const f = seat.modelPool[0]!;
    return `${f.providerId}/${f.model} (${f.reasoningLevel})${seat.modelPool.length > 1 ? ` +${seat.modelPool.length - 1}` : ""}`;
  }
  if (seat.providerId && seat.model) {
    return `${seat.providerId}/${seat.model} (${seat.reasoningLevel ?? "high"})`;
  }
  return ar ? "مخصص (بلا نماذج)" : "Custom (empty)";
}

/**
 * Command Center v5.0 — Compact 3-tab Settings.
 * Eliminates the 6-screen scroll wall (15 GM rows + 12 open pools + weak taste tags)
 * via 3 focused sub-tabs, 1-line seat accordions, and 1-click bulk actions.
 */
export function RosterAndDecisions({
  seats,
  projectSeatOverrides,
  tasteProfile,
  projects,
  selectedProjectId,
  locale,
  onChangeLocale,
}: RosterAndDecisionsProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const handleSelectLocale = (next: "ar" | "en") => {
    if (onChangeLocale) {
      onChangeLocale(next);
      return;
    }
    if (next === locale) return;
    setLocalLocale(next);
    void rpc
      .call("setLocale", { locale: next })
      .then((res) => applySnapshot(res.snapshot))
      .catch(() => undefined);
  };
  const [settingsTab, setSettingsTab] = useState<SettingsSubTab>(
    selectedProjectId ? "projects" : "defaults",
  );
  const [expandedSeatId, setExpandedSeatId] = useState<string | null>(null);
  const [showAddSeat, setShowAddSeat] = useState(false);
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState("");
  const [newSpecialty, setNewSpecialty] = useState("");
  const [newColor, setNewColor] = useState("#4d88f7");
  const [newScope, setNewScope] = useState<"global" | "project">("global");
  const [newProjectId, setNewProjectId] = useState<string>(
    selectedProjectId ?? projects[0]?.projectId ?? "",
  );
  const [identityDraftBySeat, setIdentityDraftBySeat] = useState<
    Record<
      string,
      { name: string; role: string; specialty: string; color: string; scopeValue: string }
    >
  >({});
  const [draftPickBySeat, setDraftPickBySeat] = useState<
    Record<string, ExperimentalProviderModelPickerValue>
  >({});
  const [tasteDraft, setTasteDraft] = useState("");
  const [showWeakTaste, setShowWeakTaste] = useState(false);
  const [copySourceId, setCopySourceId] = useState("");
  const [overrideProjectId, setOverrideProjectId] = useState<string | null>(
    selectedProjectId ?? projects[0]?.projectId ?? null,
  );
  const [bulkBusy, setBulkBusy] = useState(false);

  useEffect(() => {
    if (selectedProjectId) {
      setOverrideProjectId(selectedProjectId);
      setNewProjectId(selectedProjectId);
    } else if (
      !overrideProjectId ||
      !projects.some((p) => p.projectId === overrideProjectId)
    ) {
      const firstId = projects[0]?.projectId ?? null;
      setOverrideProjectId(firstId);
      if (firstId && !newProjectId) setNewProjectId(firstId);
    }
  }, [selectedProjectId, projects, overrideProjectId, newProjectId]);

  const sortedProjects = [...projects].sort((a, b) => {
    const aOv = projectSeatOverrides.filter(
      (ov) => ov.projectId === a.projectId && ov.modelMode !== "inherit",
    ).length;
    const bOv = projectSeatOverrides.filter(
      (ov) => ov.projectId === b.projectId && ov.modelMode !== "inherit",
    ).length;
    const aAct = a.ultimateGoal.trim() ? 1 : 0;
    const bAct = b.ultimateGoal.trim() ? 1 : 0;
    if (bAct !== aAct) return bAct - aAct;
    if (bOv !== aOv) return bOv - aOv;
    return a.name.localeCompare(b.name);
  });

  const overrideTargetProject =
    sortedProjects.find((p) => p.projectId === overrideProjectId) ??
    sortedProjects[0] ??
    null;

  const activeSeats = seats.filter((s) => !s.archived && s.lifecycleStatus !== "retired");
  const gmSeat = activeSeats.find((s) => s.isGm) ?? null;
  const globalSpecialistSeats = activeSeats.filter(
    (s) => !s.isGm && s.scope !== "project",
  );
  const allNonGmSeats = seats.filter((s) => !s.archived && !s.isGm);

  const getIdentityDraft = (seat: AgentSeat) =>
    identityDraftBySeat[seat.id] ?? {
      name: seat.name,
      role: seat.role,
      specialty: seat.specialty,
      color: seat.color,
      scopeValue: seat.scope === "project" && seat.projectId ? seat.projectId : "global",
    };

  const updateIdentityDraft = (
    seat: AgentSeat,
    patch: Partial<{ name: string; role: string; specialty: string; color: string; scopeValue: string }>,
  ) => {
    setIdentityDraftBySeat((prev) => ({
      ...prev,
      [seat.id]: { ...getIdentityDraft(seat), ...patch },
    }));
  };

  const positiveTaste = tasteProfile.filter((t) => t.weight > 0);
  const weakTaste = tasteProfile.filter((t) => t.weight <= 0);
  const visibleTaste = showWeakTaste ? tasteProfile : positiveTaste;

  const saveSeat = async (
    patch: Parameters<typeof rpc.call<"upsertAgentSeat">>[1],
  ) => {
    try {
      const res = await rpc.call("upsertAgentSeat", patch);
      applySnapshot(res.snapshot);
      toast.success(ar ? "تم حفظ إعدادات المقعد" : "Seat saved");
    } catch {
      toast.error(ar ? "تعذّر حفظ المقعد" : "Could not save seat");
    }
  };

  const applyGlobalPoolToAll = async (seat: AgentSeat) => {
    setBulkBusy(true);
    try {
      const res = await rpc.call("applySeatPoolToAll", {
        scope: "global",
        modelMode: seat.modelMode === "custom" ? "custom" : "auto",
        modelPool: seat.modelPool,
        poolStrategy: seat.poolStrategy,
        permissionMode: seat.permissionMode,
      });
      applySnapshot(res.snapshot);
      toast.success(
        ar
          ? "تم تطبيق الإعداد على جميع الوكلاء الافتراضيين"
          : "Applied to all default agent seats",
      );
    } catch {
      toast.error(ar ? "تعذّر التطبيق الجماعي" : "Bulk apply failed");
    } finally {
      setBulkBusy(false);
    }
  };

  const handleCopyProjectModels = async () => {
    if (!overrideTargetProject || !copySourceId) return;
    setBulkBusy(true);
    try {
      const res = await rpc.call("copyProjectModels", {
        fromProjectId: copySourceId,
        toProjectId: overrideTargetProject.projectId,
      });
      applySnapshot(res.snapshot);
      setCopySourceId("");
      toast.success(
        ar
          ? "تم نسخ إعدادات النماذج بنجاح"
          : "Copied project model configuration",
      );
    } catch {
      toast.error(ar ? "تعذّر نسخ الإعدادات" : "Copy failed");
    } finally {
      setBulkBusy(false);
    }
  };

  const getDraft = (seat: AgentSeat): ExperimentalProviderModelPickerValue =>
    draftPickBySeat[seat.id] ?? {
      providerId: seat.providerId ?? "codex",
      model: seat.model ?? "",
      reasoningLevel: (seat.reasoningLevel ?? "high") as ExperimentalProviderModelPickerValue["reasoningLevel"],
    };

  const customProjectChips = sortedProjects.filter(
    (p) =>
      p.gmMode === "custom" ||
      projectSeatOverrides.some(
        (ov) => ov.projectId === p.projectId && ov.modelMode !== "inherit",
      ),
  );

  return (
    <div className="cc-panel">
      {/* Compact language switcher */}
      <div className="cc-settings-lang-row">
        <div className="cc-settings-lang-copy">
          <span className="cc-cell-strong">
            {ar ? "لغة الواجهة" : "Interface language"}
          </span>
          <span className="cc-item-notes">
            {ar ? "فوري بدون إعادة تشغيل" : "Instant switch"}
          </span>
        </div>
        <div
          className="cc-chip-row"
          role="group"
          aria-label={ar ? "اختيار اللغة" : "Language"}
        >
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            aria-pressed={!ar}
            onClick={() => handleSelectLocale("en")}
          >
            English (LTR)
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            aria-pressed={ar}
            onClick={() => handleSelectLocale("ar")}
          >
            العربية (RTL)
          </button>
        </div>
      </div>

      {/* Compact 3-tab segmented switcher */}
      <div
        className="cc-settings-tabs"
        role="tablist"
        aria-label={ar ? "أقسام الإعدادات" : "Settings sections"}
      >
        <button
          type="button"
          role="tab"
          className="cc-btn cc-btn-sm"
          aria-selected={settingsTab === "defaults"}
          aria-pressed={settingsTab === "defaults"}
          onClick={() => setSettingsTab("defaults")}
        >
          {ar ? "النماذج الافتراضية" : "Default models"}
        </button>
        <button
          type="button"
          role="tab"
          className="cc-btn cc-btn-sm"
          aria-selected={settingsTab === "projects"}
          aria-pressed={settingsTab === "projects"}
          onClick={() => setSettingsTab("projects")}
        >
          {ar ? "تخصيص المشاريع" : "Project overrides"}
        </button>
        <button
          type="button"
          role="tab"
          className="cc-btn cc-btn-sm"
          aria-selected={settingsTab === "taste"}
          aria-pressed={settingsTab === "taste"}
          onClick={() => setSettingsTab("taste")}
        >
          {ar ? "الذوق والأتمتة" : "Taste & automation"}
        </button>
      </div>

      {/* Tab 1: Global Default Models (Executive GM + compact seat accordions) */}
      {settingsTab === "defaults" ? (
        <>
          {gmSeat ? (
            <section className="cc-section-block" aria-label="Executive GM Model">
              <h2 className="cc-section-title">
                {ar ? "نموذج المدير العام التنفيذي (Executive GM)" : "Executive GM model"}
              </h2>
              <div className="cc-tier-card">
                <div className="cc-goal-main">
                  <div className="cc-chip-row">
                    <span className="cc-seat-dot" style={{ backgroundColor: gmSeat.color }} />
                    <strong className="cc-item-title">{gmSeat.name}</strong>
                    <span className="cc-pill cc-pill-p2 cc-ltr-num">
                      {summarizeGlobalSeat(gmSeat, ar)}
                    </span>
                  </div>
                </div>
                <div className="cc-row-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={gmSeat.modelMode === "auto"}
                    onClick={() =>
                      void saveSeat({
                        id: gmSeat.id,
                        name: gmSeat.name,
                        role: gmSeat.role,
                        modelMode: "auto",
                      })
                    }
                  >
                    {ar ? "تلقائي (Auto)" : "Auto"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={gmSeat.modelMode === "custom"}
                    onClick={() =>
                      void saveSeat({
                        id: gmSeat.id,
                        name: gmSeat.name,
                        role: gmSeat.role,
                        modelMode: "custom",
                      })
                    }
                  >
                    {ar ? "مخصص" : "Custom"}
                  </button>
                  {gmSeat.modelMode === "custom" ? (
                    <>
                      <ProviderModelPicker
                        value={getDraft(gmSeat)}
                        onChange={(next) => {
                          setDraftPickBySeat((p) => ({ ...p, [gmSeat.id]: next }));
                          void saveSeat({
                            id: gmSeat.id,
                            name: gmSeat.name,
                            role: gmSeat.role,
                            modelMode: "custom",
                            providerId: next.providerId,
                            model: next.model,
                            reasoningLevel: next.reasoningLevel,
                            modelPool: [
                              {
                                providerId: next.providerId,
                                model: next.model,
                                reasoningLevel: next.reasoningLevel,
                                permissionMode: gmSeat.permissionMode,
                              },
                            ],
                          });
                        }}
                        align="end"
                      />
                      <PermissionModePicker
                        providerId={gmSeat.providerId ?? "codex"}
                        value={(gmSeat.permissionMode ?? "auto") as ExperimentalPermissionModePickerProps["value"]}
                        onChange={(next) =>
                          void saveSeat({
                            id: gmSeat.id,
                            name: gmSeat.name,
                            role: gmSeat.role,
                            permissionMode: next,
                          })
                        }
                        align="end"
                      />
                    </>
                  ) : null}
                </div>
              </div>
            </section>
          ) : null}

          <section className="cc-section-block" aria-label="Default Agent Model Pools">
            <div className="cc-row-between">
              <h2 className="cc-section-title">
                {ar
                  ? `النماذج الافتراضية للوكلاء العامّين (${globalSpecialistSeats.length})`
                  : `Default global agent pools (${globalSpecialistSeats.length})`}
              </h2>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                aria-expanded={showAddSeat}
                onClick={() => setShowAddSeat((prev) => !prev)}
              >
                {showAddSeat ? (ar ? "إلغاء" : "Cancel") : ar ? "+ وكيل جديد" : "+ New seat"}
              </button>
            </div>

            {showAddSeat ? (
              <form
                className="cc-inline-form cc-create-drawer"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!newName.trim() || !newRole.trim()) return;
                  const useProject = newScope === "project" && Boolean(newProjectId);
                  void saveSeat({
                    name: newName.trim(),
                    role: newRole.trim(),
                    specialty: newSpecialty.trim(),
                    color: newColor,
                    avatarKind: "capsule",
                    hat: "none",
                    modelMode: "auto",
                    modelPool: [],
                    scope: useProject ? "project" : "global",
                    projectId: useProject ? newProjectId : null,
                    hiredBy: "owner",
                    autoRetireWhenIdle: false,
                  }).then(() => {
                    const targetProj = useProject
                      ? projects.find((p) => p.projectId === newProjectId)
                      : null;
                    if (targetProj) {
                      toast.success(
                        ar
                          ? `أُضيف الوكيل إلى فريق مشروع ${targetProj.name}`
                          : `Added agent to ${targetProj.name} project team`,
                      );
                    }
                    setNewName("");
                    setNewRole("");
                    setNewSpecialty("");
                    setShowAddSeat(false);
                  });
                }}
              >
                <input
                  type="text"
                  className="cc-input"
                  placeholder={ar ? "اسم الوكيل الجديد" : "New agent name"}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
                <input
                  type="text"
                  className="cc-input cc-grow"
                  placeholder={ar ? "الدور الوظيفي" : "Role"}
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value)}
                />
                <input
                  type="text"
                  className="cc-input cc-grow"
                  placeholder={ar ? "التخصص (اختياري)" : "Specialty (optional)"}
                  value={newSpecialty}
                  onChange={(e) => setNewSpecialty(e.target.value)}
                />
                <select
                  className="cc-select"
                  aria-label={ar ? "نطاق الوكيل" : "Agent scope"}
                  value={newScope === "project" && newProjectId ? newProjectId : "global"}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === "global") {
                      setNewScope("global");
                    } else {
                      setNewScope("project");
                      setNewProjectId(val);
                    }
                  }}
                >
                  <option value="global">
                    {ar ? "عام لكل المشاريع" : "Global (all projects)"}
                  </option>
                  {sortedProjects.map((p) => (
                    <option key={p.projectId} value={p.projectId}>
                      {ar ? `مشروع: ${p.name}` : `Project: ${p.name}`}
                    </option>
                  ))}
                </select>
                <input
                  type="color"
                  aria-label={ar ? "لون الوكيل" : "Seat color"}
                  value={newColor}
                  onChange={(e) => setNewColor(e.target.value)}
                  className="cc-color-input"
                />
                <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
                  {ar ? "إضافة وكيل" : "Add seat"}
                </button>
              </form>
            ) : null}

            <div className="cc-accordion-list">
              {globalSpecialistSeats.map((seat) => {
                const draft = getDraft(seat);
                const idDraft = getIdentityDraft(seat);
                const pool = seat.modelPool;
                const isOpen = expandedSeatId === seat.id;
                const addDraftToPool = () => {
                  if (!draft.model.trim()) {
                    toast.error(ar ? "اختر نموذجاً أولاً" : "Select a model first");
                    return;
                  }
                  const entry: ModelChoiceEntry = {
                    providerId: draft.providerId,
                    model: draft.model,
                    reasoningLevel: draft.reasoningLevel,
                    permissionMode: seat.permissionMode,
                  };
                  void saveSeat({
                    id: seat.id,
                    name: seat.name,
                    role: seat.role,
                    modelMode: "custom",
                    modelPool: [...pool, entry].slice(0, 8),
                  });
                };
                const removeFromPool = (idx: number) => {
                  const nextPool = pool.filter((_, i) => i !== idx);
                  void saveSeat({
                    id: seat.id,
                    name: seat.name,
                    role: seat.role,
                    modelMode: nextPool.length > 0 ? seat.modelMode : "auto",
                    modelPool: nextPool,
                  });
                };
                const movePoolUp = (idx: number) => {
                  if (idx <= 0) return;
                  const nextPool = [...pool];
                  const tmp = nextPool[idx - 1]!;
                  nextPool[idx - 1] = nextPool[idx]!;
                  nextPool[idx] = tmp;
                  void saveSeat({
                    id: seat.id,
                    name: seat.name,
                    role: seat.role,
                    modelPool: nextPool,
                  });
                };

                return (
                  <div key={seat.id} className="cc-seat-row-compact">
                    <div className="cc-row-between">
                      <div className="cc-chip-row cc-grow">
                        <span className="cc-seat-dot" style={{ backgroundColor: seat.color }} />
                        <strong className="cc-item-title">{seat.name}</strong>
                        <span className="cc-meta-chip">{seat.role}</span>
                        <span className="cc-override-badge cc-ltr-num">
                          {summarizeGlobalSeat(seat, ar)}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        aria-expanded={isOpen}
                        onClick={() =>
                          setExpandedSeatId((prev) => (prev === seat.id ? null : seat.id))
                        }
                      >
                        {isOpen ? (ar ? "إغلاق" : "Close") : ar ? "تعديل" : "Edit"}
                      </button>
                    </div>

                    {isOpen ? (
                      <div className="cc-pool-body">
                        <div className="cc-identity-editor">
                          <span className="cc-label">
                            {ar ? "تعديل الهوية والنطاق:" : "Edit identity & scope:"}
                          </span>
                          <div className="cc-identity-grid">
                            <input
                              type="text"
                              dir="auto"
                              className="cc-input"
                              aria-label={ar ? `اسم الوكيل ${seat.name}` : `Rename ${seat.name}`}
                              placeholder={ar ? "الاسم" : "Name"}
                              value={idDraft.name}
                              onChange={(e) => updateIdentityDraft(seat, { name: e.target.value })}
                            />
                            <input
                              type="text"
                              dir="auto"
                              className="cc-input"
                              aria-label={ar ? "الدور" : "Role"}
                              placeholder={ar ? "الدور" : "Role"}
                              value={idDraft.role}
                              onChange={(e) => updateIdentityDraft(seat, { role: e.target.value })}
                            />
                            <input
                              type="text"
                              dir="auto"
                              className="cc-input cc-grow"
                              aria-label={ar ? "التخصص" : "Specialty"}
                              placeholder={ar ? "التخصص" : "Specialty"}
                              value={idDraft.specialty}
                              onChange={(e) => updateIdentityDraft(seat, { specialty: e.target.value })}
                            />
                            <select
                              className="cc-select"
                              aria-label={ar ? "نطاق الوكيل" : "Scope"}
                              value={idDraft.scopeValue}
                              onChange={(e) => updateIdentityDraft(seat, { scopeValue: e.target.value })}
                            >
                              <option value="global">
                                {ar ? "عام لكل المشاريع" : "Global (all projects)"}
                              </option>
                              {sortedProjects.map((p) => (
                                <option key={p.projectId} value={p.projectId}>
                                  {ar ? `مشروع: ${p.name}` : `Project: ${p.name}`}
                                </option>
                              ))}
                            </select>
                            <input
                              type="color"
                              className="cc-color-input"
                              aria-label={ar ? "لون الوكيل" : "Seat color"}
                              value={idDraft.color}
                              onChange={(e) => updateIdentityDraft(seat, { color: e.target.value })}
                            />
                            <button
                              type="button"
                              className="cc-btn cc-btn-sm cc-btn-primary"
                              onClick={() => {
                                if (!idDraft.name.trim() || !idDraft.role.trim()) return;
                                const isProj = idDraft.scopeValue !== "global";
                                void saveSeat({
                                  id: seat.id,
                                  name: idDraft.name.trim(),
                                  role: idDraft.role.trim(),
                                  specialty: idDraft.specialty.trim(),
                                  color: idDraft.color,
                                  scope: isProj ? "project" : "global",
                                  projectId: isProj ? idDraft.scopeValue : null,
                                });
                              }}
                            >
                              {ar ? "حفظ الهوية" : "Save identity"}
                            </button>
                          </div>
                        </div>

                        <div className="cc-row-actions">
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            aria-pressed={seat.modelMode === "auto"}
                            onClick={() =>
                              void saveSeat({
                                id: seat.id,
                                name: seat.name,
                                role: seat.role,
                                modelMode: "auto",
                              })
                            }
                          >
                            Auto
                          </button>
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            aria-pressed={seat.modelMode === "custom"}
                            onClick={() =>
                              void saveSeat({
                                id: seat.id,
                                name: seat.name,
                                role: seat.role,
                                modelMode: "custom",
                              })
                            }
                          >
                            {ar ? "مجموعة مخصصة" : "Multi-model"}
                          </button>
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            disabled={bulkBusy}
                            onClick={() => void applyGlobalPoolToAll(seat)}
                          >
                            {ar ? "تطبيق على جميع الوكلاء" : "Apply to all seats"}
                          </button>
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-btn-danger cc-push-end"
                            onClick={() =>
                              void rpc
                                .call("archiveAgentSeat", { id: seat.id })
                                .then((res) => applySnapshot(res.snapshot))
                            }
                          >
                            {ar ? "أرشفة" : "Archive"}
                          </button>
                        </div>

                        {seat.modelMode === "custom" ? (
                          <>
                            <div className="cc-row-actions">
                              <select
                                className="cc-select"
                                aria-label={ar ? "استراتيجية المجموعة" : "Pool strategy"}
                                value={seat.poolStrategy}
                                onChange={(e) =>
                                  void saveSeat({
                                    id: seat.id,
                                    name: seat.name,
                                    role: seat.role,
                                    poolStrategy: e.target.value as PoolStrategy,
                                  })
                                }
                              >
                                <option value="priority_fallback">
                                  {ar ? "الأولوية + بديل تلقائي" : "Priority + fallback"}
                                </option>
                                <option value="round_robin">
                                  {ar ? "توزيع دوري (Round-robin)" : "Round-robin"}
                                </option>
                              </select>
                              <ProviderModelPicker
                                value={draft}
                                onChange={(next) =>
                                  setDraftPickBySeat((prev) => ({ ...prev, [seat.id]: next }))
                                }
                                align="end"
                              />
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm cc-btn-primary"
                                onClick={addDraftToPool}
                              >
                                {ar ? "+ إضافة نموذج" : "+ Add model"}
                              </button>
                              <PermissionModePicker
                                providerId={draft.providerId}
                                value={(seat.permissionMode ?? "auto") as ExperimentalPermissionModePickerProps["value"]}
                                onChange={(next) =>
                                  void saveSeat({
                                    id: seat.id,
                                    name: seat.name,
                                    role: seat.role,
                                    permissionMode: next,
                                  })
                                }
                                align="end"
                              />
                            </div>

                            {pool.length === 0 ? (
                              <p className="cc-empty-inline">
                                {ar
                                  ? "لم تُضف نماذج بعد — سيعمل بوضع Auto."
                                  : "No models added yet — falls back to Auto."}
                              </p>
                            ) : (
                              <div className="cc-pool-chips">
                                {pool.map((entry, idx) => (
                                  <div
                                    key={`${entry.providerId}-${entry.model}-${idx}`}
                                    className="cc-pool-chip"
                                  >
                                    <span className="cc-cell-strong cc-ltr-num">#{idx + 1}</span>
                                    <span className="cc-ltr-num">
                                      {entry.providerId}/{entry.model} ({entry.reasoningLevel})
                                    </span>
                                    <button
                                      type="button"
                                      className="cc-btn cc-btn-sm"
                                      aria-label={ar ? "رفع الأولوية" : "Move up"}
                                      onClick={() => movePoolUp(idx)}
                                    >
                                      ↑
                                    </button>
                                    <button
                                      type="button"
                                      className="cc-btn cc-btn-sm"
                                      aria-label={ar ? "حذف النموذج" : "Remove model"}
                                      onClick={() => removeFromPool(idx)}
                                    >
                                      ×
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        </>
      ) : null}

      {/* Tab 2: Unified Per-Project GM + Agent Overrides */}
      {settingsTab === "projects" && overrideTargetProject ? (
        <section className="cc-section-block" aria-label="Per-Project Agent Models">
          {customProjectChips.length > 0 ? (
            <div className="cc-chip-row">
              <span className="cc-label">{ar ? "مشاريع مخصّصة:" : "Customized:"}</span>
              {customProjectChips.map((p) => (
                <button
                  key={p.projectId}
                  type="button"
                  className="cc-btn cc-btn-sm"
                  aria-pressed={p.projectId === overrideTargetProject.projectId}
                  onClick={() => setOverrideProjectId(p.projectId)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          ) : null}

          <div className="cc-row-between">
            <h2 className="cc-section-title">
              {ar ? "نماذج وكلاء المشروع" : "Per-project agent models"}
            </h2>
            <div className="cc-row-actions">
              <select
                className="cc-select"
                aria-label={
                  ar
                    ? "اختر المشروع لتخصيص وكلائه"
                    : "Select project for agent models"
                }
                value={overrideTargetProject.projectId}
                onChange={(e) => setOverrideProjectId(e.target.value)}
              >
                {sortedProjects.map((p) => {
                  const cnt = projectSeatOverrides.filter(
                    (ov) =>
                      ov.projectId === p.projectId &&
                      ov.modelMode !== "inherit",
                  ).length;
                  return (
                    <option key={p.projectId} value={p.projectId}>
                      {p.name}
                      {cnt > 0
                        ? ar
                          ? ` (${cnt} مخصّص)`
                          : ` (${cnt} custom)`
                        : ""}
                    </option>
                  );
                })}
              </select>

              {sortedProjects.length > 1 ? (
                <div className="cc-chip-row">
                  <select
                    className="cc-select"
                    aria-label={ar ? "نسخ من مشروع آخر" : "Copy from project"}
                    value={copySourceId}
                    onChange={(e) => setCopySourceId(e.target.value)}
                  >
                    <option value="">
                      {ar ? "نسخ من مشروع..." : "Copy from..."}
                    </option>
                    {sortedProjects
                      .filter((p) => p.projectId !== overrideTargetProject.projectId)
                      .map((p) => (
                        <option key={p.projectId} value={p.projectId}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                  {copySourceId ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-primary"
                      disabled={bulkBusy}
                      onClick={() => void handleCopyProjectModels()}
                    >
                      {ar ? "نسخ" : "Copy"}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <ProjectAgentModelsPanel
            project={overrideTargetProject}
            projects={sortedProjects}
            seats={allNonGmSeats}
            overrides={projectSeatOverrides}
            locale={locale}
            showProjectGm
          />
        </section>
      ) : null}

      {/* Tab 3: Adaptive Taste (Positive First) & Automation Defaults */}
      {settingsTab === "taste" ? (
        <section className="cc-section-block" aria-label="Adaptive Taste Profile">
          {overrideTargetProject ? (
            <div className="cc-tier-card">
              <div className="cc-goal-main">
                <strong className="cc-item-title">
                  {ar
                    ? `أتمتة التصعيد — ${overrideTargetProject.name}`
                    : `Escalation automation — ${overrideTargetProject.name}`}
                </strong>
                <p className="cc-item-notes">
                  {ar
                    ? "تحضير 3 حلول مرتّبة قبل طلب تدخلك في العوائق المستعصية."
                    : "Prepare top 3 ranked solutions before asking for owner intervention."}
                </p>
              </div>
              <label className="cc-checkbox-row">
                <input
                  type="checkbox"
                  checked={overrideTargetProject.autoResearchBeforeHuman}
                  onChange={(e) =>
                    void rpc
                      .call("setProjectAutonomy", {
                        projectId: overrideTargetProject.projectId,
                        autoResearchBeforeHuman: e.target.checked,
                      })
                      .then((res) => applySnapshot(res.snapshot))
                  }
                />
                <span>
                  {ar ? "تحضير أفضل 3 حلول تلقائياً" : "Auto-research top 3"}
                </span>
              </label>
            </div>
          ) : null}

          <div className="cc-row-between">
            <h2 className="cc-section-title">
              {ar
                ? `تفضيلات الذوق الفعّالة (${positiveTaste.length})`
                : `Active taste preferences (${positiveTaste.length})`}
            </h2>
            <div className="cc-row-actions">
              {weakTaste.length > 0 ? (
                <>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={showWeakTaste}
                    onClick={() => setShowWeakTaste((prev) => !prev)}
                  >
                    {showWeakTaste
                      ? ar
                        ? "إخفاء المستبعدة"
                        : "Hide weak"
                      : ar
                        ? `إظهار المستبعدة (${weakTaste.length})`
                        : `Show weak (${weakTaste.length})`}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger"
                    onClick={() =>
                      void rpc
                        .call("pruneWeakTastePreferences", { projectId: null })
                        .then((res) => {
                          applySnapshot(res.snapshot);
                          toast.success(
                            ar
                              ? `تم تنظيف ${res.removedCount} وسم ضعيف`
                              : `Removed ${res.removedCount} weak trait(s)`,
                          );
                        })
                    }
                  >
                    {ar ? "تنظيف الوسوم الضعيفة" : "Prune weak"}
                  </button>
                </>
              ) : null}
            </div>
          </div>

          <form
            className="cc-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              const trait = tasteDraft.trim();
              if (!trait) return;
              void rpc
                .call("upsertTastePreference", {
                  projectId: selectedProjectId,
                  trait,
                  category: "design",
                  weight: 3,
                  evidence: "Added manually",
                })
                .then((res) => {
                  applySnapshot(res.snapshot);
                  setTasteDraft("");
                  toast.success(ar ? "تم حفظ تفضيل الذوق" : "Taste preference saved");
                })
                .catch(() => toast.error(ar ? "تعذّر الحفظ" : "Failed to save"));
            }}
          >
            <input
              type="text"
              className="cc-input cc-grow"
              placeholder={
                ar
                  ? "أضف تفضيل ذوق (مثال: minimal, dark, compact-nav, arabic-rtl)..."
                  : "Add taste trait (e.g. minimal, dark, high-contrast)..."
              }
              value={tasteDraft}
              onChange={(e) => setTasteDraft(e.target.value)}
            />
            <button type="submit" className="cc-btn cc-btn-primary">
              {ar ? "إضافة تفضيل" : "Add trait"}
            </button>
          </form>

          {visibleTaste.length === 0 ? (
            <p className="cc-empty-inline">
              {ar
                ? "لا توجد تفضيلات فعّالة حالياً."
                : "No active preferences yet."}
            </p>
          ) : (
            <div className="cc-taste-grid">
              {visibleTaste.map((t) => (
                <div key={t.id} className="cc-taste-chip">
                  <span className="cc-cell-strong">{t.trait}</span>
                  <span className="cc-meta-chip cc-ltr-num">
                    {t.weight >= 0 ? `+${t.weight}` : String(t.weight)}
                  </span>
                  <span className="cc-meta-chip">
                    {t.projectId
                      ? projects.find((p) => p.projectId === t.projectId)?.name ?? t.projectId
                      : ar
                        ? "عام"
                        : "Global"}
                  </span>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-label={ar ? "حذف التفضيل" : "Delete preference"}
                    onClick={() =>
                      void rpc
                        .call("deleteTastePreference", { id: t.id })
                        .then((res) => applySnapshot(res.snapshot))
                    }
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
