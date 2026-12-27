import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { UrlLink, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import { resolveTextDir, type ProjectReferenceImage } from "../shared/ui-model";
import { buildPreviewImageUrl } from "./design-preview";
import { applySnapshot } from "./store";

type ProjectReferencesPanelProps = {
  projectId: string;
  references: readonly ProjectReferenceImage[];
  locale: "ar" | "en";
};

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const BLOCKED_EXTS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".com",
  ".msi",
  ".ps1",
  ".vbs",
  ".vbe",
  ".scr",
  ".dll",
  ".so",
  ".dylib",
  ".pif",
  ".lnk",
  ".reg",
  ".hta",
  ".url",
  ".wsf",
  ".wsh",
  ".jse",
  ".js",
  ".chm",
  ".msc",
  ".cpl",
  ".jar",
  ".iso",
  ".img",
  ".vhd",
  ".vhdx",
  ".html",
  ".htm",
]);

function getExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function formatSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

function extractDomain(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

export function ProjectReferencesPanel({
  projectId,
  references,
  locale,
}: ProjectReferencesPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [lightbox, setLightbox] = useState<ProjectReferenceImage | null>(null);
  const [failedRefIds, setFailedRefIds] = useState<Record<string, boolean>>({});
  const [refRetryById, setRefRetryById] = useState<Record<string, number>>({});
  const [lightboxZoomed, setLightboxZoomed] = useState(false);

  const [addMode, setAddMode] = useState<"none" | "link" | "note">("none");
  const [linkUrls, setLinkUrls] = useState("");
  const [linkLabel, setLinkLabel] = useState("");
  const [noteLabel, setNoteLabel] = useState("");
  const [noteText, setNoteText] = useState("");
  const [savingInline, setSavingInline] = useState(false);

  useEffect(() => {
    setFailedRefIds({});
    setRefRetryById({});
    setLightbox(null);
    setLightboxZoomed(false);
  }, [projectId]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLightbox(null);
        setLightboxZoomed(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  const refImageSrc = (img: ProjectReferenceImage) => {
    const base = buildPreviewImageUrl(img.filePath);
    const retry = refRetryById[img.id] ?? 0;
    return retry > 0 ? `${base}&r=${retry}` : base;
  };

  const handleRetryRef = (id: string) => {
    setFailedRefIds((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setRefRetryById((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    let added = 0;
    try {
      for (const file of Array.from(fileList)) {
        const ext = getExt(file.name);
        if (BLOCKED_EXTS.has(ext)) {
          toast.error(
            ar
              ? `ملف تنفيذي محظور لأسباب أمنية: ${file.name}`
              : `Blocked executable file type: ${file.name}`,
          );
          continue;
        }
        if (file.size === 0 || file.size > MAX_FILE_BYTES) {
          toast.error(
            ar
              ? `حجم الملف يجب أن يكون أقل من 15 MB: ${file.name}`
              : `File exceeds 15 MB limit: ${file.name}`,
          );
          continue;
        }
        const dataBase64 = await readFileAsBase64(file);
        const label = file.name.replace(/\.[^.]+$/, "").slice(0, 120) || "reference";
        const res = await rpc.call("addProjectReferenceFile", {
          projectId,
          label,
          filename: file.name,
          mimeType: file.type || undefined,
          dataBase64,
        });
        applySnapshot(res.snapshot);
        added += 1;
      }
      if (added > 0) {
        toast.success(
          ar
            ? `تمت إضافة ${added} مرجع إلى المشروع`
            : `Added ${added} reference(s) to project`,
        );
      }
    } catch (err) {
      toast.error(String(err).slice(0, 140));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleAddLinks = async (e: React.FormEvent) => {
    e.preventDefault();
    const lines = linkUrls
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return;
    setSavingInline(true);
    let added = 0;
    try {
      for (const url of lines) {
        const res = await rpc.call("addProjectReferenceLink", {
          projectId,
          label: lines.length === 1 && linkLabel.trim() ? linkLabel.trim() : undefined,
          url,
        });
        applySnapshot(res.snapshot);
        added += 1;
      }
      setLinkUrls("");
      setLinkLabel("");
      setAddMode("none");
      toast.success(
        ar ? `تمت إضافة ${added} رابط مرجعي` : `Added ${added} reference link(s)`,
      );
    } catch (err) {
      toast.error(String(err).slice(0, 140));
    } finally {
      setSavingInline(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteLabel.trim() || !noteText.trim()) return;
    setSavingInline(true);
    try {
      const res = await rpc.call("addProjectReferenceNote", {
        projectId,
        label: noteLabel.trim(),
        noteText: noteText.trim(),
      });
      applySnapshot(res.snapshot);
      setNoteLabel("");
      setNoteText("");
      setAddMode("none");
      toast.success(ar ? "تمت إضافة الملاحظة المرجعية" : "Reference note saved");
    } catch (err) {
      toast.error(String(err).slice(0, 140));
    } finally {
      setSavingInline(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await rpc.call("deleteProjectReferenceImage", { id });
      applySnapshot(res.snapshot);
      if (lightbox?.id === id) setLightbox(null);
      toast.success(ar ? "تم حذف المرجع" : "Reference removed");
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    }
  };

  const handleOpenFile = async (ref: ProjectReferenceImage) => {
    try {
      const res = await rpc.call("openProjectReference", { id: ref.id });
      if (!res.ok) {
        toast.error(res.error || (ar ? "تعذّر فتح الملف" : "Could not open file"));
      }
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    }
  };

  const imageRefs = references.filter((r) => (r.kind ?? "image") === "image" && r.filePath);
  const otherRefs = references.filter((r) => (r.kind ?? "image") !== "image" || !r.filePath);

  return (
    <div
      className={dragActive ? "cc-ref-section cc-ref-drag" : "cc-ref-section"}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        void handleFiles(e.dataTransfer.files);
      }}
    >
      <div className="cc-ref-bar">
        <div className="cc-chip-row">
          <span className="cc-label">
            {ar ? "مراجع المشروع والهدف" : "Project & goal references"}
          </span>
          <span className="cc-meta-chip cc-ltr-num">{references.length}</span>
        </div>

        <div className="cc-ref-toolbar">
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => void handleFiles(e.target.files)}
          />
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-ref-add-btn"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            {uploading
              ? ar ? "جاري الرفع..." : "Uploading..."
              : ar ? "+ ملفات" : "+ Files"}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-ref-add-btn"
            aria-pressed={addMode === "link"}
            onClick={() => setAddMode((m) => (m === "link" ? "none" : "link"))}
          >
            {ar ? "+ رابط" : "+ Link"}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-ref-add-btn"
            aria-pressed={addMode === "note"}
            onClick={() => setAddMode((m) => (m === "note" ? "none" : "note"))}
          >
            {ar ? "+ ملاحظة" : "+ Note"}
          </button>
        </div>
      </div>

      {addMode === "link" ? (
        <form className="cc-ref-inline-form" onSubmit={(e) => void handleAddLinks(e)}>
          <input
            type="text"
            className="cc-input"
            dir="auto"
            placeholder={ar ? "عنوان اختياري للرابط..." : "Optional title..."}
            value={linkLabel}
            onChange={(e) => setLinkLabel(e.target.value)}
          />
          <textarea
            className="cc-textarea"
            rows={2}
            dir="ltr"
            placeholder={
              ar
                ? "https://... (رابط واحد أو عدة روابط، كل رابط في سطر)"
                : "https://... (one or multiple URLs, one per line)"
            }
            value={linkUrls}
            onChange={(e) => setLinkUrls(e.target.value)}
          />
          <div className="cc-row-actions">
            <button
              type="submit"
              className="cc-btn cc-btn-sm cc-btn-primary"
              disabled={savingInline || !linkUrls.trim()}
            >
              {savingInline ? (ar ? "يحفظ..." : "Saving...") : ar ? "إضافة" : "Add"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => setAddMode("none")}
            >
              {ar ? "إلغاء" : "Cancel"}
            </button>
          </div>
        </form>
      ) : null}

      {addMode === "note" ? (
        <form className="cc-ref-inline-form" onSubmit={(e) => void handleAddNote(e)}>
          <input
            type="text"
            className="cc-input"
            dir="auto"
            placeholder={ar ? "عنوان الملاحظة أو المواصفة..." : "Note or spec title..."}
            value={noteLabel}
            onChange={(e) => setNoteLabel(e.target.value)}
          />
          <textarea
            className="cc-textarea"
            rows={3}
            dir="auto"
            placeholder={
              ar
                ? "اكتب المتطلبات، القيود، أو مقتطفات المراجع هنا..."
                : "Write requirements, constraints, or reference excerpts here..."
            }
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
          />
          <div className="cc-row-actions">
            <button
              type="submit"
              className="cc-btn cc-btn-sm cc-btn-primary"
              disabled={savingInline || !noteLabel.trim() || !noteText.trim()}
            >
              {savingInline ? (ar ? "يحفظ..." : "Saving...") : ar ? "حفظ الملاحظة" : "Save note"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => setAddMode("none")}
            >
              {ar ? "إلغاء" : "Cancel"}
            </button>
          </div>
        </form>
      ) : null}

      {references.length === 0 ? (
        <p className="cc-empty-inline">
          {ar
            ? "أضف صوراً أو مستندات (PDF/MD/JSON/Office) أو روابط أو ملاحظات — أو اسحبها هنا ليتّبعها GM والوكلاء تلقائياً."
            : "Add or drop images, documents (PDF/MD/JSON/Office), links, or notes so GM and workers follow them automatically."}
        </p>
      ) : (
        <div className="cc-section-block">
          {imageRefs.length > 0 ? (
            <div className="cc-ref-grid">
              {imageRefs.map((img) => {
                const isBroken = Boolean(failedRefIds[img.id]);
                return (
                  <div key={img.id} className="cc-ref-card">
                    {isBroken ? (
                      <div className="cc-ref-thumb-fallback" role="status">
                        <span className="cc-ev-fallback-title">
                          {ar ? "تعذّر عرض الصورة" : "Image unavailable"}
                        </span>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-ev-mini-btn"
                          onClick={() => handleRetryRef(img.id)}
                        >
                          {ar ? "إعادة المحاولة" : "Retry"}
                        </button>
                      </div>
                    ) : (
                      <img
                        src={refImageSrc(img)}
                        alt={img.label}
                        className="cc-ref-thumb"
                        onError={() =>
                          setFailedRefIds((prev) => ({ ...prev, [img.id]: true }))
                        }
                      />
                    )}
                    <div className="cc-ref-meta">
                      <span className="cc-ref-label" title={img.label} dir="auto">
                        {img.label}
                      </span>
                      <div className="cc-ref-actions">
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-ref-action-btn"
                          onClick={() => {
                            setLightboxZoomed(false);
                            setLightbox(img);
                          }}
                        >
                          {ar ? "تكبير" : "View"}
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-danger cc-ref-action-btn"
                          aria-label={ar ? `حذف ${img.label}` : `Remove ${img.label}`}
                          onClick={() => void handleDelete(img.id)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          {otherRefs.length > 0 ? (
            <div className="cc-ref-file-list">
              {otherRefs.map((ref) => {
                const kind = ref.kind ?? "file";
                const extBadge =
                  kind === "link"
                    ? "LINK"
                    : kind === "note"
                      ? "NOTE"
                      : (getExt(ref.originalFilename || ref.filePath).replace(/^\./, "") || "FILE").toUpperCase();
                const sizeText = formatSize(ref.fileSize);

                if (kind === "note") {
                  return (
                    <div key={ref.id} className="cc-ref-file-card">
                      <div className="cc-row-between">
                        <div className="cc-chip-row">
                          <span className="cc-meta-chip cc-ref-kind-badge">{extBadge}</span>
                          <strong className="cc-ref-label" dir={resolveTextDir(ref.label, locale)}>
                            {ref.label}
                          </strong>
                        </div>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-danger cc-ref-action-btn"
                          aria-label={ar ? `حذف ${ref.label}` : `Remove ${ref.label}`}
                          onClick={() => void handleDelete(ref.id)}
                        >
                          ×
                        </button>
                      </div>
                      <details className="cc-calm-details">
                        <summary className="cc-calm-summary">
                          {ar ? "عرض نص الملاحظة" : "Show note text"}
                        </summary>
                        <div className="cc-calm-details-body">
                          <p className="cc-ref-note-body" dir={resolveTextDir(ref.noteText ?? "", locale)}>
                            {ref.noteText}
                          </p>
                        </div>
                      </details>
                    </div>
                  );
                }

                if (kind === "link") {
                  return (
                    <div key={ref.id} className="cc-ref-file-card">
                      <div className="cc-row-between">
                        <div className="cc-ref-file-info">
                          <span className="cc-meta-chip cc-ref-kind-badge">{extBadge}</span>
                          <div className="cc-ref-file-text">
                            {ref.url ? (
                              <UrlLink href={ref.url} className="cc-site-link">
                                <span dir="auto">{ref.label}</span>
                              </UrlLink>
                            ) : (
                              <span className="cc-ref-label" dir="auto">{ref.label}</span>
                            )}
                            <span className="cc-item-notes" dir="ltr">
                              {extractDomain(ref.url)}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-danger cc-ref-action-btn"
                          aria-label={ar ? `حذف ${ref.label}` : `Remove ${ref.label}`}
                          onClick={() => void handleDelete(ref.id)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  );
                }

                return (
                  <div key={ref.id} className="cc-ref-file-card">
                    <div className="cc-row-between">
                      <div className="cc-ref-file-info">
                        <span className="cc-meta-chip cc-ref-kind-badge">{extBadge}</span>
                        <div className="cc-ref-file-text">
                          <span className="cc-ref-label" dir={resolveTextDir(ref.label, locale)}>
                            {ref.label}
                          </span>
                          <span className="cc-item-notes cc-ltr-num">
                            {[ref.originalFilename, sizeText].filter(Boolean).join(" — ")}
                          </span>
                        </div>
                      </div>
                      <div className="cc-ref-actions">
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-ref-action-btn"
                          onClick={() => void handleOpenFile(ref)}
                        >
                          {ar ? "فتح" : "Open"}
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-danger cc-ref-action-btn"
                          aria-label={ar ? `حذف ${ref.label}` : `Remove ${ref.label}`}
                          onClick={() => void handleDelete(ref.id)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      )}

      {(() => {
        if (!lightbox) return null;
        const isBroken = Boolean(failedRefIds[lightbox.id]);
        const node = (
          <div
            className="cc-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={lightbox.label}
            dir={ar ? "rtl" : "ltr"}
            onClick={() => {
              setLightbox(null);
              setLightboxZoomed(false);
            }}
          >
            <div
              className="cc-lightbox-dialog cc-lightbox-dialog-wide"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="cc-row-between">
                <strong className="cc-card-title" dir="auto">{lightbox.label}</strong>
                <div className="cc-row-actions">
                  {!isBroken ? (
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      aria-pressed={lightboxZoomed}
                      onClick={() => setLightboxZoomed((z) => !z)}
                    >
                      {lightboxZoomed
                        ? ar
                          ? "ملاءمة للشاشة"
                          : "Fit screen"
                        : "100%"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-lightbox-close"
                    onClick={() => {
                      setLightbox(null);
                      setLightboxZoomed(false);
                    }}
                  >
                    {ar ? "إغلاق" : "Close"}
                  </button>
                </div>
              </div>
              <div
                className={
                  lightboxZoomed
                    ? "cc-lightbox-stage cc-lightbox-stage-zoomed"
                    : "cc-lightbox-stage"
                }
              >
                {isBroken ? (
                  <div className="cc-lightbox-fallback" role="status">
                    <span className="cc-ev-fallback-title">
                      {ar ? "تعذّر عرض الصورة المرجعية" : "Reference image unavailable"}
                    </span>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-ev-mini-btn"
                      onClick={() => handleRetryRef(lightbox.id)}
                    >
                      {ar ? "إعادة المحاولة" : "Retry"}
                    </button>
                  </div>
                ) : (
                  <img
                    src={refImageSrc(lightbox)}
                    alt={lightbox.label}
                    className={
                      lightboxZoomed
                        ? "cc-lightbox-img cc-lightbox-img-zoomed"
                        : "cc-lightbox-img"
                    }
                    onClick={() => setLightboxZoomed((z) => !z)}
                    onError={() =>
                      setFailedRefIds((prev) => ({ ...prev, [lightbox.id]: true }))
                    }
                  />
                )}
              </div>
              <div className="cc-row-between">
                <span className="cc-meta-chip">{lightbox.mimeType}</span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-danger"
                  onClick={() => void handleDelete(lightbox.id)}
                >
                  {ar ? "حذف المرجع" : "Delete reference"}
                </button>
              </div>
            </div>
          </div>
        );
        return typeof document !== "undefined" ? createPortal(node, document.body) : node;
      })()}
    </div>
  );
}
