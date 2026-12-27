import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  STAGE_LABELS_AR,
  STAGE_LABELS_EN,
  computeDagLayers,
  isTaskWaitingOnDependencies,
  resolveTextDir,
  type TaskItem,
} from "../shared/ui-model";
import { applySnapshot } from "./store";

type TaskDagViewProps = {
  tasks: readonly TaskItem[];
  projectId: string | null;
  locale: "ar" | "en";
  onInspectTask: (taskId: string) => void;
};

/**
 * Interactive DAG dependency layer view showing topological waves, critical path,
 * owned-path scopes, waiting_deps indicators, and quick dependency linking.
 */
export function TaskDagView({
  tasks,
  projectId,
  locale,
  onInspectTask,
}: TaskDagViewProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const [linkTargetId, setLinkTargetId] = useState<string | null>(null);
  const [selectedDepIds, setSelectedDepIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const { layers, criticalPathIds, edges } = computeDagLayers(tasks);
  const stageLabels = ar ? STAGE_LABELS_AR : STAGE_LABELS_EN;
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  const openDepEditor = (task: TaskItem) => {
    setLinkTargetId(task.id);
    setSelectedDepIds([...(task.dependsOn ?? [])]);
  };

  const handleSaveDeps = async () => {
    if (!linkTargetId) return;
    setSaving(true);
    try {
      const sanitizedDeps = Array.from(
        new Set(selectedDepIds.map((s) => s.trim()).filter(Boolean)),
      ).slice(0, 30);
      const res = await rpc.call("setTaskDependencies", {
        taskId: linkTargetId,
        dependsOn: sanitizedDeps,
      });
      applySnapshot(res.snapshot);
      setLinkTargetId(null);
      toast.success(ar ? "تم تحديث الاعتماديات" : "Dependencies updated");
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setSaving(false);
    }
  };

  const editingTask = linkTargetId ? taskById.get(linkTargetId) ?? null : null;

  useEffect(() => {
    if (!editingTask) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLinkTargetId(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [editingTask]);

  if (tasks.length === 0) {
    return (
      <section className="cc-panel" dir={ar ? "rtl" : "ltr"}>
        <p className="cc-item-notes">
          {ar
            ? "لا توجد مهام لعرض مخطط الاعتماديات بعد."
            : "No tasks yet to render the dependency graph."}
        </p>
      </section>
    );
  }

  const waitingCount = tasks.filter((t) => isTaskWaitingOnDependencies(t, tasks)).length;
  const eligibleDepTasks = editingTask
    ? tasks.filter(
        (t) => t.id !== editingTask.id && t.projectId === editingTask.projectId,
      )
    : [];

  return (
    <section
      className="cc-panel cc-dag-panel"
      dir={ar ? "rtl" : "ltr"}
      aria-label={ar ? "مخطط اعتماديات المهام" : "Task Dependency Graph"}
    >
      <div className="cc-row-between">
        <div className="cc-chip-row">
          <h3 className="cc-section-title">
            {ar ? "مخطط الاعتماديات (DAG)" : "Dependency Graph (DAG)"}
          </h3>
          <span className="cc-meta-chip">
            {ar ? "الموجات: " : "Waves: "}
            <span className="cc-ltr-num">{layers.length}</span>
          </span>
          <span className="cc-meta-chip">
            {ar ? "الروابط: " : "Edges: "}
            <span className="cc-ltr-num">{edges.length}</span>
          </span>
          {waitingCount > 0 ? (
            <span className="cc-pill cc-dag-waiting-pill">
              {ar ? "بانتظار اعتمادية: " : "Waiting deps: "}
              <span className="cc-ltr-num">{waitingCount}</span>
            </span>
          ) : null}
          <span className="cc-meta-chip cc-dag-critical-chip">
            {ar ? "المسار الحرج: " : "Critical path: "}
            <span className="cc-ltr-num">{criticalPathIds.size}</span>
          </span>
        </div>
        {projectId ? (
          <span className="cc-item-notes">
            {ar
              ? "تنطلق كل موجة تلقائياً فور اكتمال تبعياتها."
              : "Each wave auto-starts once its dependencies complete."}
          </span>
        ) : null}
      </div>

      <div className="cc-dag-layers">
        {layers.map((layer, idx) => (
          <div key={idx} className="cc-dag-layer">
            <div className="cc-dag-layer-header">
              <span className="cc-label">
                {ar ? (
                  <>
                    الموجة <span className="cc-ltr-num">{idx + 1}</span>
                  </>
                ) : (
                  <>
                    Wave <span className="cc-ltr-num">{idx + 1}</span>
                  </>
                )}
              </span>
              <span className="cc-meta-chip cc-ltr-num">{layer.length}</span>
            </div>

            <div className="cc-dag-nodes">
              {layer.map((task) => {
                const isCritical = criticalPathIds.has(task.id);
                const waiting = isTaskWaitingOnDependencies(task, tasks);
                const depCount = (task.dependsOn ?? []).length;
                const unmetCount = (task.dependsOn ?? []).filter((d) => {
                  const dt = taskById.get(d);
                  return dt && dt.stage !== "done";
                }).length;
                const hasReceipt =
                  task.lastExecutionReceipt &&
                  task.lastExecutionReceipt.harnessPassed !== null;
                return (
                  <div
                    key={task.id}
                    className={`cc-dag-node ${isCritical ? "cc-dag-node-critical" : ""} ${waiting ? "cc-dag-node-waiting" : ""}`}
                  >
                    <button
                      type="button"
                      className="cc-dag-node-main"
                      onClick={() => onInspectTask(task.id)}
                    >
                      <div className="cc-dag-node-top">
                        <span className={`cc-pill cc-stage-${task.stage}`}>
                          {waiting
                            ? ar
                              ? "بانتظار اعتمادية"
                              : "Waiting deps"
                            : stageLabels[task.stage]}
                        </span>
                        {isCritical ? (
                          <span className="cc-meta-chip cc-dag-critical-chip">
                            {ar ? "حرج" : "Critical"}
                          </span>
                        ) : null}
                      </div>
                      <div className="cc-dag-node-title" dir={resolveTextDir(task.title, locale)}>
                        {task.title}
                      </div>
                      <div className="cc-chip-row">
                        <span className="cc-meta-chip cc-ltr-num">
                          {task.progressPct}%
                        </span>
                        {depCount > 0 ? (
                          <span className="cc-meta-chip">
                            {ar ? "تبعيات: " : "Deps: "}
                            <span className="cc-ltr-num">
                              {depCount - unmetCount}/{depCount}
                            </span>
                          </span>
                        ) : null}
                        {hasReceipt ? (
                          <span
                            className={`cc-pill ${task.lastExecutionReceipt!.harnessPassed ? "cc-stage-done" : "cc-stage-blocked"}`}
                          >
                            {task.lastExecutionReceipt!.harnessPassed
                              ? ar
                                ? "تحقق ✓"
                                : "Verified"
                              : ar
                                ? "فشل تحقق"
                                : "Check failed"}
                          </span>
                        ) : null}
                        {task.mergeStatus && task.mergeStatus !== "none" ? (
                          <span className="cc-meta-chip">
                            {task.mergeStatus}
                          </span>
                        ) : null}
                      </div>
                    </button>

                    <div className="cc-dag-node-actions">
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => openDepEditor(task)}
                      >
                        {ar ? "ربط تبعيات" : "Edit deps"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {editingTask
        ? (() => {
            const modalNode = (
              <div
                className="cc-modal-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label={ar ? "تعديل اعتماديات المهمة" : "Edit task dependencies"}
                dir={ar ? "rtl" : "ltr"}
                onClick={(e) => {
                  if (e.target === e.currentTarget) setLinkTargetId(null);
                }}
              >
                <div className="cc-modal-dialog">
                  <h3 className="cc-section-title" dir={resolveTextDir(editingTask.title, locale)}>
                    {ar ? "تبعيات المهمة: " : "Dependencies for: "}
                    {editingTask.title}
                  </h3>
                  {eligibleDepTasks.length === 0 ? (
                    <p className="cc-item-notes">
                      {ar
                        ? "لا توجد مهام أخرى في نفس المشروع."
                        : "No other tasks in this project."}
                    </p>
                  ) : (
                    <div className="cc-dag-dep-list">
                      {eligibleDepTasks.map((cand) => {
                        const checked = selectedDepIds.includes(cand.id);
                        return (
                          <label key={cand.id} className="cc-dag-dep-option">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedDepIds((prev) => [...new Set([...prev, cand.id])]);
                                } else {
                                  setSelectedDepIds((prev) => prev.filter((id) => id !== cand.id));
                                }
                              }}
                            />
                            <span dir={resolveTextDir(cand.title, locale)}>{cand.title}</span>
                            <span className={`cc-pill cc-stage-${cand.stage}`}>
                              {stageLabels[cand.stage]}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                  <div className="cc-modal-actions">
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() => setLinkTargetId(null)}
                    >
                      {ar ? "إلغاء" : "Cancel"}
                    </button>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-primary"
                      disabled={saving}
                      onClick={() => void handleSaveDeps()}
                    >
                      {saving
                        ? ar
                          ? "جاري الحفظ..."
                          : "Saving..."
                        : ar
                          ? "حفظ التبعيات"
                          : "Save dependencies"}
                    </button>
                  </div>
                </div>
              </div>
            );
            return typeof document !== "undefined"
              ? createPortal(modalNode, document.body)
              : modalNode;
          })()
        : null}
    </section>
  );
}
