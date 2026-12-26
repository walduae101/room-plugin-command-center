import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import type { ProjectProfile } from "../shared/ui-model";
import { applySnapshot } from "./store";

type MergeFileMode = "subfolder" | "root";
type MergeAfterAction = "hide" | "delete" | "keep";

type MergePreview = {
  targetProjectId: string;
  targetName: string;
  targetPath: string | null;
  fileMode: MergeFileMode;
  subfolderPrefix: string;
  excludeHeavyDirs: boolean;
  sources: Array<{
    projectId: string;
    name: string;
    sourcePath: string | null;
    destinationPath: string | null;
    threadCount: number;
    archivedThreadCount: number;
    activeThreadCount: number;
    opsGmThreadCount: number;
    fileCount: number;
    totalBytes: number;
    conflictCount: number;
    milestoneCount: number;
    taskCount: number;
    referenceCount: number;
    decisionCount: number;
  }>;
  totals: {
    threads: number;
    archivedThreads: number;
    activeThreads: number;
    files: number;
    totalBytes: number;
    conflicts: number;
    milestones: number;
    tasks: number;
    references: number;
    decisions: number;
  };
  warnings: string[];
};

type MergeResult = {
  targetProjectId: string;
  movedThreads: number;
  archivedOpsThreads: number;
  copiedFiles: number;
  copiedBytes: number;
  renamedConflicts: string[];
  movedMilestones: number;
  movedTasks: number;
  movedDecisions: number;
  movedEscalations: number;
  movedReferences: number;
  movedSeats: number;
  mergedOverrides: number;
  destinationDirs: Array<{ sourceProjectId: string; sourceName: string; destDir: string }>;
  warnings: string[];
};

type ProjectMergeModalProps = {
  projects: readonly ProjectProfile[];
  initialSourceProjectId?: string | null;
  locale: "ar" | "en";
  onClose: () => void;
  onMerged?: (targetProjectId: string) => void;
};

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function ProjectMergeModal({
  projects,
  initialSourceProjectId,
  locale,
  onClose,
  onMerged,
}: ProjectMergeModalProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";

  const available = projects.filter((p) => !p.hidden);
  const defaultTarget =
    available.find((p) => p.projectId !== initialSourceProjectId)?.projectId ??
    available[0]?.projectId ??
    "";

  const [targetProjectId, setTargetProjectId] = useState(defaultTarget);
  const [sourceIds, setSourceIds] = useState<string[]>(
    initialSourceProjectId && initialSourceProjectId !== defaultTarget
      ? [initialSourceProjectId]
      : [],
  );
  const [fileMode, setFileMode] = useState<MergeFileMode>("subfolder");
  const [excludeHeavyDirs, setExcludeHeavyDirs] = useState(true);
  const [mergeGoals, setMergeGoals] = useState(true);
  const [afterAction, setAfterAction] = useState<MergeAfterAction>("hide");
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [result, setResult] = useState<MergeResult | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const toggleSource = (pid: string) => {
    setPreview(null);
    setSourceIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid],
    );
  };

  const handleTargetChange = (nextTarget: string) => {
    setTargetProjectId(nextTarget);
    setPreview(null);
    setSourceIds((prev) => prev.filter((id) => id !== nextTarget));
  };

  const handlePreview = async () => {
    if (!targetProjectId || sourceIds.length === 0) return;
    setBusy(true);
    try {
      const res = await rpc.call("previewMergeProjects", {
        targetProjectId,
        sourceProjectIds: sourceIds,
        fileMode,
        subfolderPrefix: "merged",
        excludeHeavyDirs,
      });
      setPreview(res.preview);
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const handleExecute = async () => {
    if (!targetProjectId || sourceIds.length === 0) return;
    setBusy(true);
    try {
      const res = await rpc.call("mergeCloudroomProjects", {
        targetProjectId,
        sourceProjectIds: sourceIds,
        fileMode,
        subfolderPrefix: "merged",
        excludeHeavyDirs,
        mergeGoals,
        afterMergeSourceAction: afterAction,
      });
      applySnapshot(res.snapshot);
      setResult(res.result);
      toast.success(
        ar
          ? `تم دمج المشاريع: ${res.result.movedThreads} محادثة و${res.result.copiedFiles} ملفاً`
          : `Merged: ${res.result.movedThreads} chats and ${res.result.copiedFiles} files`,
      );
      onMerged?.(targetProjectId);
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const candidateSources = available.filter((p) => p.projectId !== targetProjectId);

  return (
    <div
      className="cc-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ar ? "دمج المشاريع" : "Merge projects"}
      dir={dir}
      onClick={onClose}
    >
      <div className="cc-modal-dialog cc-modal-dialog-wide" onClick={(e) => e.stopPropagation()}>
        <div className="cc-row-between">
          <h3 className="cc-section-title">
            {ar ? "دمج المشاريع (المحادثات والملفات والمهام)" : "Merge projects (chats, files & tasks)"}
          </h3>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-lightbox-close"
            onClick={onClose}
          >
            {ar ? "إغلاق" : "Close"}
          </button>
        </div>

        {result ? (
          <div className="cc-modal-form">
            <div className="cc-merge-summary-grid">
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "المحادثات المنقولة" : "Moved chats"}</span>
                <strong className="cc-card-title cc-ltr-num">{result.movedThreads}</strong>
              </div>
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "الملفات المنسوخة" : "Copied files"}</span>
                <strong className="cc-card-title cc-ltr-num">{result.copiedFiles}</strong>
              </div>
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "الحجم المنسوخ" : "Copied size"}</span>
                <strong className="cc-card-title cc-ltr-num">{formatBytes(result.copiedBytes)}</strong>
              </div>
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "المهام المنقولة" : "Moved tasks"}</span>
                <strong className="cc-card-title cc-ltr-num">{result.movedTasks}</strong>
              </div>
            </div>
            {result.renamedConflicts.length > 0 ? (
              <div className="cc-field-group">
                <span className="cc-label">
                  {ar
                    ? `ملفات حُفظت بأسماء منفصلة لتجنب الكتابة الفوقية (${result.renamedConflicts.length}):`
                    : `Renamed conflict files (${result.renamedConflicts.length}):`}
                </span>
                <p className="cc-item-notes" dir="ltr">
                  {result.renamedConflicts.slice(0, 8).join(", ")}
                  {result.renamedConflicts.length > 8 ? "..." : ""}
                </p>
              </div>
            ) : null}
            {result.warnings.length > 0 ? (
              <div className="cc-merge-warnings">
                {result.warnings.map((w, i) => (
                  <p key={i} className="cc-item-notes" dir="auto">{w}</p>
                ))}
              </div>
            ) : null}
            <p className="cc-item-notes">
              {ar
                ? "ملاحظة أمان: تم الإبقاء على مجلدات المشاريع المصدر الأصلية على القرص دون حذف."
                : "Safety note: Original source directories on disk were kept untouched."}
            </p>
            <div className="cc-modal-actions">
              <button type="button" className="cc-btn cc-btn-primary" onClick={onClose}>
                {ar ? "تم" : "Done"}
              </button>
            </div>
          </div>
        ) : !preview ? (
          <div className="cc-modal-form">
            <div className="cc-field-group">
              <label htmlFor="cc-merge-target" className="cc-label">
                {ar ? "المشروع الهدف (الذي سيبقى ويستقبل الدمج)" : "Target project (receives everything)"}
              </label>
              <select
                id="cc-merge-target"
                className="cc-select"
                value={targetProjectId}
                onChange={(e) => handleTargetChange(e.target.value)}
              >
                {available.map((p) => (
                  <option key={p.projectId} value={p.projectId}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="cc-field-group">
              <span className="cc-label">
                {ar
                  ? `المشاريع المصدر (المراد دمجها داخل الهدف — ${sourceIds.length} محدد)`
                  : `Source projects to merge in (${sourceIds.length} selected)`}
              </span>
              {candidateSources.length === 0 ? (
                <p className="cc-item-notes">
                  {ar ? "تحتاج إلى مشروعين على الأقل لتنفيذ الدمج." : "You need at least two projects to merge."}
                </p>
              ) : (
                <div className="cc-merge-source-list">
                  {candidateSources.map((p) => {
                    const checked = sourceIds.includes(p.projectId);
                    return (
                      <label key={p.projectId} className="cc-checkbox-row cc-merge-source-row">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSource(p.projectId)}
                        />
                        <span className="cc-ref-file-text">
                          <span className="cc-card-title" dir="auto">{p.name}</span>
                          {p.sourcePath ? (
                            <span className="cc-item-notes cc-ltr-num" dir="ltr">
                              {p.sourcePath}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="cc-field-group">
              <span className="cc-label">{ar ? "طريقة دمج المجلدات والملفات" : "Folder & file merge mode"}</span>
              <label className="cc-checkbox-row">
                <input
                  type="radio"
                  name="cc-merge-file-mode"
                  checked={fileMode === "subfolder"}
                  onChange={() => {
                    setFileMode("subfolder");
                    setPreview(null);
                  }}
                />
                <span>
                  {ar ? (
                    <>
                      مجلد فرعي آمن: <code className="cc-ltr-num">merged/&lt;name&gt;</code> (موصى به)
                    </>
                  ) : (
                    <>
                      Safe subfolder: <code className="cc-ltr-num">merged/&lt;name&gt;</code> (Recommended)
                    </>
                  )}
                </span>
              </label>
              <label className="cc-checkbox-row">
                <input
                  type="radio"
                  name="cc-merge-file-mode"
                  checked={fileMode === "root"}
                  onChange={() => {
                    setFileMode("root");
                    setPreview(null);
                  }}
                />
                <span>
                  {ar
                    ? "دمج في جذر المشروع الهدف مع حفظ الملفات المتعارضة بأسماء منفصلة"
                    : "Merge into target root (renaming conflicting files without overwriting)"}
                </span>
              </label>
            </div>

            <div className="cc-field-group">
              <label className="cc-checkbox-row">
                <input
                  type="checkbox"
                  checked={excludeHeavyDirs}
                  onChange={(e) => {
                    setExcludeHeavyDirs(e.target.checked);
                    setPreview(null);
                  }}
                />
                <span>
                  {ar
                    ? "استبعاد مجلدات الكاش الثقيلة (node_modules, dist, build, .venv...) مع استبعاد .git دائماً"
                    : "Exclude heavy build/cache folders (node_modules, dist, build, .venv...) — .git always excluded"}
                </span>
              </label>
              <label className="cc-checkbox-row">
                <input
                  type="checkbox"
                  checked={mergeGoals}
                  onChange={(e) => setMergeGoals(e.target.checked)}
                />
                <span>
                  {ar ? "دمج الأهداف النهائية للمشاريع المصدر داخل الهدف" : "Append source ultimate goals into target goal"}
                </span>
              </label>
            </div>

            <div className="cc-field-group">
              <label htmlFor="cc-merge-after-action" className="cc-label">
                {ar ? "إجراء بعد الدمج للمشاريع المصدر" : "After merge, for source projects"}
              </label>
              <select
                id="cc-merge-after-action"
                className="cc-select"
                value={afterAction}
                onChange={(e) => setAfterAction(e.target.value as MergeAfterAction)}
              >
                <option value="hide">
                  {ar ? "إخفاء المشروع المصدر بأمان (موصى به)" : "Hide source project safely (Recommended)"}
                </option>
                <option value="delete">
                  {ar ? "حذف سجل المشروع المصدر من Cloudroom (الملفات تبقى على القرص)" : "Delete source project record (disk folder kept)"}
                </option>
                <option value="keep">
                  {ar ? "إبقاؤه ظاهراً كما هو" : "Keep source project visible"}
                </option>
              </select>
            </div>

            <div className="cc-modal-actions">
              <button type="button" className="cc-btn" onClick={onClose}>
                {ar ? "إلغاء" : "Cancel"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-primary"
                disabled={busy || !targetProjectId || sourceIds.length === 0}
                onClick={() => void handlePreview()}
              >
                {busy
                  ? ar ? "جاري الفحص..." : "Scanning..."
                  : ar ? "معاينة الدمج" : "Preview merge"}
              </button>
            </div>
          </div>
        ) : (
          <div className="cc-modal-form">
            <p className="cc-item-notes" dir={dir}>
              {ar ? (
                <>
                  سيتم دمج <span className="cc-ltr-num">{preview.sources.length}</span> مشروع في{" "}
                  <strong dir="auto">{preview.targetName}</strong> بأمان دون حذف مجلدات المصدر الأصلية من القرص.
                </>
              ) : (
                `Merging ${preview.sources.length} project(s) into ${preview.targetName} safely without deleting original source folders.`
              )}
            </p>

            <div className="cc-merge-summary-grid">
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "محادثات ستُنقل" : "Chats to move"}</span>
                <strong className="cc-card-title cc-ltr-num">{preview.totals.threads}</strong>
              </div>
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "ملفات ستُنسخ" : "Files to copy"}</span>
                <strong className="cc-card-title cc-ltr-num">{preview.totals.files}</strong>
              </div>
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "الحجم التقريبي" : "Total size"}</span>
                <strong className="cc-card-title cc-ltr-num">{formatBytes(preview.totals.totalBytes)}</strong>
              </div>
              <div className="cc-merge-stat">
                <span className="cc-item-notes">{ar ? "مهام / معالم" : "Tasks / milestones"}</span>
                <strong className="cc-card-title cc-ltr-num">
                  {preview.totals.tasks}/{preview.totals.milestones}
                </strong>
              </div>
            </div>

            <div className="cc-ref-file-list">
              {preview.sources.map((s) => (
                <div key={s.projectId} className="cc-ref-file-card">
                  <div className="cc-ref-file-text">
                    <strong className="cc-card-title" dir="auto">{s.name}</strong>
                    <span className="cc-item-notes">
                      {ar ? (
                        <>
                          محادثات: <span className="cc-ltr-num">{s.threadCount}</span> · ملفات:{" "}
                          <span className="cc-ltr-num">{s.fileCount}</span> · مهام:{" "}
                          <span className="cc-ltr-num">{s.taskCount}</span>
                          {s.conflictCount > 0 ? (
                            <>
                              {" "}· تعارضات أسماء: <span className="cc-ltr-num">{s.conflictCount}</span>
                            </>
                          ) : null}
                        </>
                      ) : (
                        `Chats: ${s.threadCount} · Files: ${s.fileCount} · Tasks: ${s.taskCount}${s.conflictCount > 0 ? ` · Conflicts: ${s.conflictCount}` : ""}`
                      )}
                    </span>
                    {s.destinationPath ? (
                      <span className="cc-item-notes cc-ltr-num" dir="ltr">
                        {s.destinationPath}
                      </span>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>

            {preview.warnings.length > 0 ? (
              <div className="cc-merge-warnings">
                {preview.warnings.map((w, i) => (
                  <p key={i} className="cc-item-notes" dir="auto">{w}</p>
                ))}
              </div>
            ) : null}

            <div className="cc-modal-actions">
              <button
                type="button"
                className="cc-btn"
                disabled={busy}
                onClick={() => setPreview(null)}
              >
                {ar ? "رجوع" : "Back"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-primary"
                disabled={busy}
                onClick={() => void handleExecute()}
              >
                {busy
                  ? ar ? "جاري تنفيذ الدمج..." : "Merging..."
                  : ar ? "تأكيد وتنفيذ الدمج" : "Confirm & merge"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
