import { useState } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRpc,
  type ExperimentalPermissionModePickerProps,
  type ExperimentalProviderModelPickerValue,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  resolveTextDir,
  type AgentSeat,
  type ModelChoiceEntry,
  type PoolStrategy,
  type ProjectProfile,
  type ProjectSeatMode,
  type ProjectSeatOverride,
} from "../shared/ui-model";
import { applySnapshot } from "./store";

type ProjectAgentModelsPanelProps = {
  project: ProjectProfile;
  projects?: readonly ProjectProfile[];
  seats: readonly AgentSeat[];
  overrides: readonly ProjectSeatOverride[];
  locale: "ar" | "en";
  compact?: boolean;
  showProjectGm?: boolean;
};

type IdentityDraft = {
  name: string;
  role: string;
  specialty: string;
  color: string;
  scopeValue: string;
};

function getGlobalSeatEntries(seat: AgentSeat): ModelChoiceEntry[] {
  if (seat.modelMode !== "custom") return [];
  if (seat.modelPool.length > 0) return [...seat.modelPool];
  if (seat.providerId && seat.model) {
    return [
      {
        providerId: seat.providerId,
        model: seat.model,
        reasoningLevel: seat.reasoningLevel ?? "high",
        permissionMode: seat.permissionMode,
      },
    ];
  }
  return [];
}

function formatDefaultSummary(seat: AgentSeat, ar: boolean): string {
  const entries = getGlobalSeatEntries(seat);
  if (entries.length === 0) {
    return ar ? "افتراضي: Auto" : "Default: Auto";
  }
  const first = entries[0]!;
  const extra = entries.length > 1 ? ` +${entries.length - 1}` : "";
  return `${ar ? "افتراضي:" : "Default:"} ${first.providerId}/${first.model} (${first.reasoningLevel})${extra}`;
}

function formatSeatPoolSummary(seat: AgentSeat, ar: boolean): string {
  if (seat.modelMode !== "custom") return ar ? "Auto" : "Auto";
  if (seat.modelPool.length > 0) {
    const f = seat.modelPool[0]!;
    return `${f.providerId}/${f.model}${seat.modelPool.length > 1 ? ` +${seat.modelPool.length - 1}` : ""}`;
  }
  if (seat.providerId && seat.model) return `${seat.providerId}/${seat.model}`;
  return ar ? "مخصص (بلا نماذج)" : "Custom (empty)";
}

function SeatCuteBadge({ name, color }: { name: string; color: string }) {
  const initial = (name.trim().charAt(0) || "A").toUpperCase();
  return (
    <span
      className="cc-seat-badge"
      style={{ backgroundColor: color || "#4d88f7" }}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
}

/**
 * Per-project agent team & model overrides panel with 3 clear sections:
 * 1. Dedicated Project Team (rename, scope, retire, + add project-only agent)
 * 2. Global Specialists (per-project model overrides)
 * 3. Retired Project Agents (collapsible drawer with 1-click reactivate)
 */
export function ProjectAgentModelsPanel({
  project,
  projects,
  seats,
  overrides,
  locale,
  compact = false,
  showProjectGm = false,
}: ProjectAgentModelsPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const allProjects = projects && projects.length > 0 ? projects : [project];

  const [draftPickBySeat, setDraftPickBySeat] = useState<
    Record<string, ExperimentalProviderModelPickerValue>
  >({});
  const [identityDrafts, setIdentityDrafts] = useState<Record<string, IdentityDraft>>({});
  const [expandedSeatId, setExpandedSeatId] = useState<string | null>(null);
  const [showAddProjectSeat, setShowAddProjectSeat] = useState(false);
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState("");
  const [newSpecialty, setNewSpecialty] = useState("");
  const [newColor, setNewColor] = useState("#0ea5e9");
  const [bulkBusy, setBulkBusy] = useState(false);

  const nonGmSeats = seats.filter((s) => !s.archived && !s.isGm);
  const projectActiveSeats = nonGmSeats.filter(
    (s) =>
      s.scope === "project" &&
      s.projectId === project.projectId &&
      s.lifecycleStatus !== "retired",
  );
  const projectRetiredSeats = nonGmSeats.filter(
    (s) =>
      s.scope === "project" &&
      s.projectId === project.projectId &&
      s.lifecycleStatus === "retired",
  );
  const globalSpecialistSeats = nonGmSeats.filter(
    (s) => s.scope !== "project" && s.lifecycleStatus !== "retired",
  );

  const overrideBySeat = new Map<string, ProjectSeatOverride>();
  for (const ov of overrides) {
    if (ov.projectId === project.projectId) {
      overrideBySeat.set(ov.seatId, ov);
    }
  }

  const activeOverrideCount = globalSpecialistSeats.filter((seat) => {
    const ov = overrideBySeat.get(seat.id);
    return ov && ov.modelMode !== "inherit";
  }).length;

  const getDraft = (
    seat: AgentSeat,
    ov: ProjectSeatOverride | undefined,
  ): ExperimentalProviderModelPickerValue => {
    const key = `${project.projectId}:${seat.id}`;
    if (draftPickBySeat[key]) return draftPickBySeat[key]!;
    const first = ov?.modelPool[0] ?? getGlobalSeatEntries(seat)[0];
    return {
      providerId: first?.providerId ?? seat.providerId ?? "codex",
      model: first?.model ?? seat.model ?? "",
      reasoningLevel: (first?.reasoningLevel ??
        seat.reasoningLevel ??
        "high") as ExperimentalProviderModelPickerValue["reasoningLevel"],
    };
  };

  const setDraft = (seatId: string, next: ExperimentalProviderModelPickerValue) => {
    const key = `${project.projectId}:${seatId}`;
    setDraftPickBySeat((prev) => ({ ...prev, [key]: next }));
  };

  const getIdentityDraft = (seat: AgentSeat): IdentityDraft =>
    identityDrafts[seat.id] ?? {
      name: seat.name,
      role: seat.role,
      specialty: seat.specialty,
      color: seat.color,
      scopeValue: seat.scope === "project" && seat.projectId ? seat.projectId : "global",
    };

  const updateIdentityDraft = (seat: AgentSeat, patch: Partial<IdentityDraft>) => {
    setIdentityDrafts((prev) => ({
      ...prev,
      [seat.id]: { ...getIdentityDraft(seat), ...patch },
    }));
  };

  const saveSeat = async (
    patch: Parameters<typeof rpc.call<"upsertAgentSeat">>[1],
  ) => {
    try {
      const res = await rpc.call("upsertAgentSeat", patch);
      if (patch.id) {
        setIdentityDrafts((prev) => {
          if (!(patch.id! in prev)) return prev;
          const next = { ...prev };
          delete next[patch.id!];
          return next;
        });
      }
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? "تم حفظ بيانات الوكيل" : "Agent saved");
    } catch {
      toast.error(ar ? "تعذّر حفظ بيانات الوكيل" : "Could not save agent");
    }
  };

  const retireSeat = async (seat: AgentSeat) => {
    try {
      const res = await rpc.call("retireAgentSeat", {
        id: seat.id,
        reason: ar ? "تقاعد يدوي من إعدادات المشروع" : "Manually retired from project settings",
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? `تمت إحالة ${seat.name} للتقاعد` : `Retired ${seat.name}`);
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err);
      toast.error(
        msg.includes("SEAT_HAS_ACTIVE_TASKS")
          ? ar
            ? "لا يمكن تقاعد الوكيل ولديه مهام جارية الآن"
            : "Cannot retire agent with active doing/review tasks"
          : ar
            ? "تعذّرت إحالة الوكيل للتقاعد"
            : "Could not retire agent",
      );
    }
  };

  const reactivateSeat = async (seat: AgentSeat) => {
    try {
      const res = await rpc.call("reactivateAgentSeat", { id: seat.id });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? `تمت إعادة تفعيل ${seat.name}` : `Reactivated ${seat.name}`);
    } catch {
      toast.error(ar ? "تعذّرت إعادة التفعيل" : "Could not reactivate agent");
    }
  };

  const saveOverride = async (patch: {
    seatId: string;
    modelMode?: ProjectSeatMode;
    modelPool?: ModelChoiceEntry[];
    poolStrategy?: PoolStrategy;
    permissionMode?: string | null;
  }) => {
    try {
      const res = await rpc.call("upsertProjectSeatOverride", {
        projectId: project.projectId,
        ...patch,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar ? "تم حفظ نموذج الوكيل للمشروع" : "Project agent model saved",
      );
    } catch {
      toast.error(
        ar ? "تعذّر حفظ إعداد المشروع" : "Could not save project override",
      );
    }
  };

  const applyPoolToAllProjectSeats = async (
    mode: ProjectSeatMode,
    pool: ModelChoiceEntry[],
    strategy: PoolStrategy,
    permissionMode: string | null,
  ) => {
    setBulkBusy(true);
    try {
      const res = await rpc.call("applySeatPoolToAll", {
        scope: "project",
        projectId: project.projectId,
        modelMode: mode,
        modelPool: pool,
        poolStrategy: strategy,
        permissionMode,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar
          ? "تم تطبيق الإعداد على كل وكلاء المشروع"
          : "Applied to all seats in this project",
      );
    } catch {
      toast.error(ar ? "تعذّر التطبيق الجماعي" : "Bulk apply failed");
    } finally {
      setBulkBusy(false);
    }
  };

  const applyGmToAllProjects = async () => {
    setBulkBusy(true);
    try {
      const res = await rpc.call("applyProjectGmToAll", {
        gmMode: project.gmMode,
        gmProviderId: project.gmProviderId,
        gmModel: project.gmModel,
        gmReasoningLevel: project.gmReasoningLevel,
        gmPermissionMode: project.gmPermissionMode,
        gmModelPool: project.gmModelPool ?? [],
        gmPoolStrategy: project.gmPoolStrategy ?? "priority_fallback",
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar ? "تم تطبيق نموذج GM على كل المشاريع" : "Applied GM model to all projects",
      );
    } catch {
      toast.error(ar ? "تعذّر تطبيق GM على الكل" : "Could not apply GM to all");
    } finally {
      setBulkBusy(false);
    }
  };

  const resetAll = async () => {
    try {
      const res = await rpc.call("resetProjectSeatOverrides", {
        projectId: project.projectId,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar
          ? "تمت إعادة جميع وكلاء المشروع للافتراضي"
          : "Reset all project seats to defaults",
      );
    } catch {
      toast.error(
        ar ? "تعذّرت إعادة الضبط" : "Could not reset project overrides",
      );
    }
  };

  return (
    <div
      className={
        compact
          ? "cc-project-models-panel cc-project-models-compact"
          : "cc-project-models-panel"
      }
    >
      <div className="cc-project-models-head">
        <div className="cc-chip-row">
          <span
            className={
              activeOverrideCount > 0
                ? "cc-override-badge cc-override-badge-active"
                : "cc-override-badge"
            }
          >
            {ar ? "مخصص:" : "Custom:"}{" "}
            <span className="cc-ltr-num">
              {activeOverrideCount}/{globalSpecialistSeats.length}
            </span>{" "}
            {ar ? "عام" : "global"}
          </span>
          <span className="cc-meta-chip cc-ltr-num">
            {ar
              ? `فريق المشروع: ${projectActiveSeats.length}`
              : `Project team: ${projectActiveSeats.length}`}
          </span>
        </div>
        <div className="cc-row-actions">
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-btn-primary"
            aria-expanded={showAddProjectSeat}
            onClick={() => setShowAddProjectSeat((p) => !p)}
          >
            {showAddProjectSeat
              ? ar
                ? "إلغاء"
                : "Cancel"
              : ar
                ? "+ وكيل خاص بهذا المشروع"
                : "+ Project agent"}
          </button>
          {activeOverrideCount > 0 ? (
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => void resetAll()}
            >
              {ar ? "إعادة الكل للافتراضي" : "Reset defaults"}
            </button>
          ) : null}
        </div>
      </div>

      {showAddProjectSeat ? (
        <form
          className="cc-inline-form cc-create-drawer"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newName.trim() || !newRole.trim()) return;
            void saveSeat({
              name: newName.trim(),
              role: newRole.trim(),
              specialty: newSpecialty.trim(),
              color: newColor,
              avatarKind: "capsule",
              hat: "none",
              modelMode: "auto",
              modelPool: [],
              scope: "project",
              projectId: project.projectId,
              hiredBy: "owner",
              autoRetireWhenIdle: false,
            }).then(() => {
              setNewName("");
              setNewRole("");
              setNewSpecialty("");
              setShowAddProjectSeat(false);
            });
          }}
        >
          <input
            type="text"
            className="cc-input"
            dir={resolveTextDir(newName, locale)}
            placeholder={ar ? `اسم وكيل ${project.name}` : `${project.name} agent name`}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <input
            type="text"
            className="cc-input cc-grow"
            dir={resolveTextDir(newRole, locale)}
            placeholder={ar ? "الدور الوظيفي" : "Role"}
            value={newRole}
            onChange={(e) => setNewRole(e.target.value)}
          />
          <input
            type="text"
            className="cc-input cc-grow"
            dir={resolveTextDir(newSpecialty, locale)}
            placeholder={ar ? "التخصص (اختياري)" : "Specialty (optional)"}
            value={newSpecialty}
            onChange={(e) => setNewSpecialty(e.target.value)}
          />
          <input
            type="color"
            className="cc-color-input"
            aria-label={ar ? "لون الوكيل" : "Seat color"}
            value={newColor}
            onChange={(e) => setNewColor(e.target.value)}
          />
          <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
            {ar ? "إضافة للمشروع" : "Add to project"}
          </button>
        </form>
      ) : null}

      {showProjectGm ? (
        <div className="cc-tier-card cc-pool-card">
          <div className="cc-row-between">
            <div className="cc-chip-row">
              <strong className="cc-item-title">
                {ar ? "مدير المشروع (GM)" : "Project GM"}
              </strong>
              <span className="cc-meta-chip cc-ltr-num">
                {project.gmMode === "inherit"
                  ? ar
                    ? "يرث افتراضي مديري المشاريع"
                    : "Inherits All Projects' GM"
                  : project.gmMode === "auto"
                    ? ar
                      ? "ذكي تلقائي (Smart Harness)"
                      : "Smart Auto"
                    : `${project.gmProviderId ?? "codex"}/${project.gmModel || "default"} (${project.gmReasoningLevel ?? "high"})`}
              </span>
            </div>
            <div className="cc-row-actions">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                aria-pressed={project.gmMode === "inherit"}
                onClick={() =>
                  void rpc
                    .call("updateProjectProfile", {
                      projectId: project.projectId,
                      gmMode: "inherit",
                    })
                    .then((res) => applySnapshot(res.snapshot))
                }
              >
                {ar ? "يرث الافتراضي" : "Inherit"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                aria-pressed={project.gmMode === "auto"}
                onClick={() =>
                  void rpc
                    .call("updateProjectProfile", {
                      projectId: project.projectId,
                      gmMode: "auto",
                    })
                    .then((res) => applySnapshot(res.snapshot))
                }
              >
                {ar ? "ذكي تلقائي" : "Smart Auto"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                aria-pressed={project.gmMode === "custom"}
                onClick={() =>
                  void rpc
                    .call("updateProjectProfile", {
                      projectId: project.projectId,
                      gmMode: "custom",
                    })
                    .then((res) => applySnapshot(res.snapshot))
                }
              >
                {ar ? "مخصص" : "Custom"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={bulkBusy}
                onClick={() => void applyGmToAllProjects()}
              >
                {ar ? "تطبيق GM على الكل" : "Apply GM to all"}
              </button>
            </div>
          </div>

          {project.gmMode === "custom" ? (
            <div className="cc-pool-body">
              <div className="cc-row-actions">
                <ProviderModelPicker
                  value={{
                    providerId: project.gmProviderId ?? "codex",
                    model: project.gmModel ?? "",
                    reasoningLevel: (project.gmReasoningLevel ??
                      "high") as ExperimentalProviderModelPickerValue["reasoningLevel"],
                  }}
                  onChange={(next) =>
                    void rpc
                      .call("updateProjectProfile", {
                        projectId: project.projectId,
                        gmMode: "custom",
                        gmProviderId: next.providerId,
                        gmModel: next.model,
                        gmReasoningLevel: next.reasoningLevel,
                      })
                      .then((res) => applySnapshot(res.snapshot))
                  }
                  align="end"
                />
                <PermissionModePicker
                  providerId={project.gmProviderId ?? "codex"}
                  value={
                    (project.gmPermissionMode ??
                      "auto") as ExperimentalPermissionModePickerProps["value"]
                  }
                  onChange={(next) =>
                    void rpc
                      .call("updateProjectProfile", {
                        projectId: project.projectId,
                        gmPermissionMode: next,
                      })
                      .then((res) => applySnapshot(res.snapshot))
                  }
                  align="end"
                />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Section 1: Dedicated Project Agents */}
      <div className="cc-seat-subgroup">
        <h3 className="cc-subgroup-title">
          {ar
            ? `فريق المشروع المخصّص (${projectActiveSeats.length})`
            : `Dedicated project team (${projectActiveSeats.length})`}
        </h3>
        {projectActiveSeats.length === 0 ? (
          <p className="cc-empty-inline">
            {ar
              ? "لا يوجد وكلاء مخصّصون لهذا المشروع بعد. يوظّف GM اختصاصيين تلقائياً حسب المهام أو يمكنك إضافة وكيل يدوياً."
              : "No dedicated agents for this project yet. GM hires specialists dynamically based on tasks, or add one manually."}
          </p>
        ) : (
          <div className="cc-accordion-list">
            {projectActiveSeats.map((seat) => {
              const isOpen = expandedSeatId === seat.id;
              const idDraft = getIdentityDraft(seat);
              const draft = getDraft(seat, undefined);
              const isGmHired = seat.hiredBy === "gm" || seat.hiredBy === "executive_gm";
              return (
                <div key={seat.id} className="cc-seat-row-compact cc-seat-row-project">
                  <div className="cc-row-between">
                    <div className="cc-chip-row cc-grow">
                      <SeatCuteBadge name={seat.name} color={seat.color} />
                      <strong className="cc-item-title">{seat.name}</strong>
                      <span className="cc-meta-chip">{seat.role}</span>
                      <span className={isGmHired ? "cc-tone-pill cc-tone-primary" : "cc-meta-chip"}>
                        {isGmHired ? (ar ? "توظيف GM" : "GM hired") : ar ? "يدوي" : "Manual"}
                      </span>
                      <span className="cc-override-badge cc-ltr-num">
                        {formatSeatPoolSummary(seat, ar)}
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
                  {seat.hireReason ? (
                    <span className="cc-item-notes">{seat.hireReason}</span>
                  ) : null}

                  {isOpen ? (
                    <div className="cc-pool-body">
                      <div className="cc-identity-editor">
                        <span className="cc-label">
                          {ar ? "تعديل الاسم والدور والنطاق:" : "Rename & edit scope:"}
                        </span>
                        <div className="cc-identity-grid">
                          <input
                            type="text"
                            dir="auto"
                            className="cc-input"
                            aria-label={ar ? `اسم الوكيل ${seat.name}` : `Rename ${seat.name}`}
                            value={idDraft.name}
                            onChange={(e) => updateIdentityDraft(seat, { name: e.target.value })}
                          />
                          <input
                            type="text"
                            dir="auto"
                            className="cc-input"
                            aria-label={ar ? "الدور" : "Role"}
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
                            {allProjects.map((p) => (
                              <option key={p.projectId} value={p.projectId}>
                                {ar ? `مشروع: ${p.name}` : `Project: ${p.name}`}
                              </option>
                            ))}
                          </select>
                          <input
                            type="color"
                            className="cc-color-input"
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
                            {ar ? "حفظ الهوية" : "Save"}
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
                          {ar ? "مخصص" : "Custom"}
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-danger cc-push-end"
                          onClick={() => void retireSeat(seat)}
                        >
                          {ar ? "إحالة للتقاعد" : "Retire"}
                        </button>
                      </div>

                      {seat.modelMode === "custom" ? (
                        <>
                          <div className="cc-row-actions">
                            <select
                              className="cc-select cc-settings-action-btn"
                              aria-label={
                                ar ? `استراتيجية ${seat.name}` : `${seat.name} pool strategy`
                              }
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
                              onChange={(next) => setDraft(seat.id, next)}
                              align="end"
                            />
                            <button
                              type="button"
                              className="cc-btn cc-btn-sm cc-btn-primary cc-settings-action-btn"
                              onClick={() => {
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
                                  modelPool: [...seat.modelPool, entry].slice(0, 8),
                                });
                              }}
                            >
                              {ar ? "+ إضافة نموذج" : "+ Add model"}
                            </button>
                            <PermissionModePicker
                              providerId={draft.providerId || seat.providerId || "codex"}
                              value={
                                (seat.permissionMode ??
                                  "auto") as ExperimentalPermissionModePickerProps["value"]
                              }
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

                          {seat.modelPool.length === 0 ? (
                            <p className="cc-empty-inline">
                              {ar
                                ? "لم تُضف نماذج بعد — سيعمل بوضع Auto حتى تضيف نموذجاً."
                                : "No models added yet — falls back to Auto."}
                            </p>
                          ) : (
                            <div className="cc-pool-chips">
                              {seat.modelPool.map((entry, idx) => (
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
                                    disabled={idx === 0}
                                    onClick={() => {
                                      if (idx <= 0) return;
                                      const nextPool = [...seat.modelPool];
                                      const tmp = nextPool[idx - 1]!;
                                      nextPool[idx - 1] = nextPool[idx]!;
                                      nextPool[idx] = tmp;
                                      void saveSeat({
                                        id: seat.id,
                                        name: seat.name,
                                        role: seat.role,
                                        modelMode: "custom",
                                        modelPool: nextPool,
                                      });
                                    }}
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    className="cc-btn cc-btn-sm"
                                    aria-label={ar ? "حذف النموذج" : "Remove model"}
                                    onClick={() => {
                                      const nextPool = seat.modelPool.filter((_, i) => i !== idx);
                                      void saveSeat({
                                        id: seat.id,
                                        name: seat.name,
                                        role: seat.role,
                                        modelMode: nextPool.length > 0 ? "custom" : "auto",
                                        modelPool: nextPool,
                                      });
                                    }}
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
        )}
      </div>

      {/* Section 2: Global Specialists (per-project model overrides) */}
      <div className="cc-seat-subgroup">
        <h3 className="cc-subgroup-title">
          {ar
            ? `الوكلاء العامّون — تخصيص نماذجهم لـ ${project.name} (${globalSpecialistSeats.length})`
            : `Global specialists — overrides for ${project.name} (${globalSpecialistSeats.length})`}
        </h3>
        <div className="cc-accordion-list">
          {globalSpecialistSeats.map((seat) => {
            const ov = overrideBySeat.get(seat.id);
            const mode: ProjectSeatMode = ov?.modelMode ?? "inherit";
            const pool = ov?.modelPool ?? [];
            const strategy: PoolStrategy = ov?.poolStrategy ?? seat.poolStrategy;
            const draft = getDraft(seat, ov);
            const globalEntries = getGlobalSeatEntries(seat);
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
                permissionMode: ov?.permissionMode ?? seat.permissionMode,
              };
              void saveOverride({
                seatId: seat.id,
                modelMode: "custom",
                modelPool: [...pool, entry].slice(0, 8),
                poolStrategy: strategy,
              });
            };

            const copyFromDefault = () => {
              if (globalEntries.length === 0) return;
              void saveOverride({
                seatId: seat.id,
                modelMode: "custom",
                modelPool: globalEntries.map((e) => ({ ...e })),
                poolStrategy: seat.poolStrategy,
                permissionMode: seat.permissionMode,
              });
            };

            const removeFromPool = (idx: number) => {
              const nextPool = pool.filter((_, i) => i !== idx);
              void saveOverride({
                seatId: seat.id,
                modelMode: nextPool.length > 0 ? "custom" : "inherit",
                modelPool: nextPool,
              });
            };

            const movePoolUp = (idx: number) => {
              if (idx <= 0) return;
              const nextPool = [...pool];
              const tmp = nextPool[idx - 1]!;
              nextPool[idx - 1] = nextPool[idx]!;
              nextPool[idx] = tmp;
              void saveOverride({
                seatId: seat.id,
                modelMode: "custom",
                modelPool: nextPool,
              });
            };

            const effectiveBadge =
              mode === "auto"
                ? {
                    cls: "cc-override-badge cc-override-badge-active",
                    text: ar ? "تلقائي (للمشروع)" : "Project Auto",
                  }
                : mode === "custom"
                  ? {
                      cls: "cc-override-badge cc-override-badge-active",
                      text:
                        pool.length > 0
                          ? `${pool[0]!.providerId}/${pool[0]!.model}${pool.length > 1 ? ` +${pool.length - 1}` : ""}`
                          : ar
                            ? "مخصص (بلا نماذج)"
                            : "Custom (empty)",
                    }
                  : {
                      cls: "cc-meta-chip",
                      text: formatDefaultSummary(seat, ar),
                    };

            return (
              <div key={seat.id} className="cc-seat-row-compact">
                <div className="cc-row-between">
                  <div className="cc-chip-row cc-grow">
                    <SeatCuteBadge name={seat.name} color={seat.color} />
                    <strong className="cc-item-title">{seat.name}</strong>
                    <span className="cc-meta-chip">{seat.role}</span>
                    <span className={`${effectiveBadge.cls} cc-ltr-num`}>
                      {effectiveBadge.text}
                    </span>
                  </div>
                  <div className="cc-row-actions">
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
                </div>

                {isOpen ? (
                  <div className="cc-pool-body">
                    <div className="cc-row-actions">
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        aria-pressed={mode === "inherit"}
                        onClick={() =>
                          void saveOverride({
                            seatId: seat.id,
                            modelMode: "inherit",
                          })
                        }
                      >
                        {ar ? "الافتراضي" : "Default"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        aria-pressed={mode === "auto"}
                        onClick={() =>
                          void saveOverride({
                            seatId: seat.id,
                            modelMode: "auto",
                          })
                        }
                      >
                        Auto
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        aria-pressed={mode === "custom"}
                        onClick={() =>
                          void saveOverride({
                            seatId: seat.id,
                            modelMode: "custom",
                          })
                        }
                      >
                        {ar ? "مخصص للمشروع" : "Custom"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-push-end"
                        disabled={bulkBusy}
                        onClick={() =>
                          void applyPoolToAllProjectSeats(
                            mode,
                            pool,
                            strategy,
                            ov?.permissionMode ?? seat.permissionMode,
                          )
                        }
                      >
                        {ar ? "تطبيق على كل وكلاء المشروع" : "Apply to all project seats"}
                      </button>
                    </div>

                    {mode === "custom" ? (
                      <>
                        <div className="cc-row-actions">
                          <select
                            className="cc-select"
                            aria-label={
                              ar
                                ? `استراتيجية ${seat.name} للمشروع`
                                : `${seat.name} pool strategy for project`
                            }
                            value={strategy}
                            onChange={(e) =>
                              void saveOverride({
                                seatId: seat.id,
                                modelMode: "custom",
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
                            onChange={(next) => setDraft(seat.id, next)}
                            align="end"
                          />
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-btn-primary"
                            onClick={addDraftToPool}
                          >
                            {ar ? "+ إضافة نموذج" : "+ Add model"}
                          </button>
                          {pool.length === 0 && globalEntries.length > 0 ? (
                            <button
                              type="button"
                              className="cc-btn cc-btn-sm"
                              onClick={copyFromDefault}
                            >
                              {ar ? "نسخ من الافتراضي" : "Copy default"}
                            </button>
                          ) : null}
                          <PermissionModePicker
                            providerId={draft.providerId}
                            value={
                              (ov?.permissionMode ??
                                seat.permissionMode ??
                                "auto") as ExperimentalPermissionModePickerProps["value"]
                            }
                            onChange={(next) =>
                              void saveOverride({
                                seatId: seat.id,
                                modelMode: "custom",
                                permissionMode: next,
                              })
                            }
                            align="end"
                          />
                        </div>

                        {pool.length === 0 ? (
                          <p className="cc-empty-inline">
                            {ar
                              ? "لم تُضف نماذج بعد — سيستخدم افتراضي الوكيل حتى تضيف نموذجاً."
                              : "No models added yet — falls back to the global seat default."}
                          </p>
                        ) : (
                          <div className="cc-pool-chips">
                            {pool.map((entry, idx) => (
                              <div
                                key={`${entry.providerId}-${entry.model}-${idx}`}
                                className="cc-pool-chip"
                              >
                                <span className="cc-cell-strong cc-ltr-num">
                                  #{idx + 1}
                                </span>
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
      </div>

      {/* Section 3: Collapsible Retired Project Agents */}
      {projectRetiredSeats.length > 0 ? (
        <details className="cc-retired-drawer">
          <summary className="cc-subgroup-title">
            {ar
              ? `وكلاء متقاعدون (${projectRetiredSeats.length})`
              : `Retired agents (${projectRetiredSeats.length})`}
          </summary>
          <div className="cc-accordion-list">
            {projectRetiredSeats.map((seat) => (
              <div key={seat.id} className="cc-seat-row-compact cc-seat-row-retired">
                <div className="cc-row-between">
                  <div className="cc-chip-row cc-grow">
                    <span className="cc-seat-dot" style={{ backgroundColor: seat.color }} />
                    <strong className="cc-item-title">{seat.name}</strong>
                    <span className="cc-meta-chip">{seat.role}</span>
                    {seat.retireReason ? (
                      <span className="cc-item-notes">{seat.retireReason}</span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    onClick={() => void reactivateSeat(seat)}
                  >
                    {ar ? "إعادة تفعيل" : "Reactivate"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
