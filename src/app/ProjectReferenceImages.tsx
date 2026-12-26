import { useEffect, useRef, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import type { ProjectReferenceImage } from "../shared/ui-model";
import { buildPreviewImageUrl } from "./design-preview";
import { applySnapshot } from "./store";

type ProjectReferenceImagesProps = {
  projectId: string;
  images: readonly ProjectReferenceImage[];
  locale: "ar" | "en";
};

const ACCEPTED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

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

export function ProjectReferenceImages({
  projectId,
  images,
  locale,
}: ProjectReferenceImagesProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [lightbox, setLightbox] = useState<ProjectReferenceImage | null>(null);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    let added = 0;
    try {
      for (const file of Array.from(fileList)) {
        if (!ACCEPTED_TYPES.has(file.type)) {
          toast.error(
            ar
              ? `نوع ملف غير مدعوم: ${file.name}`
              : `Unsupported image type: ${file.name}`,
          );
          continue;
        }
        if (file.size > 6 * 1024 * 1024) {
          toast.error(
            ar
              ? `الصورة تتجاوز 6 MB: ${file.name}`
              : `Image exceeds 6 MB: ${file.name}`,
          );
          continue;
        }
        const dataBase64 = await readFileAsBase64(file);
        const label = file.name.replace(/\.[^.]+$/, "").slice(0, 120) || "reference";
        const res = await rpc.call("uploadProjectReferenceImage", {
          projectId,
          label,
          mimeType: file.type as
            | "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "image/svg+xml",
          dataBase64,
        });
        applySnapshot(res.snapshot);
        added += 1;
      }
      if (added > 0) {
        toast.success(
          ar
            ? `تم رفع ${added} صورة مرجعية للمشروع`
            : `Uploaded ${added} reference image(s)`,
        );
      }
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await rpc.call("deleteProjectReferenceImage", { id });
      applySnapshot(res.snapshot);
      if (lightbox?.id === id) setLightbox(null);
      toast.success(ar ? "تم حذف الصورة المرجعية" : "Reference image removed");
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    }
  };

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
            {ar ? "الصور المرجعية للتصميم" : "Design reference images"}
          </span>
          <span className="cc-meta-chip cc-ltr-num">{images.length}</span>
        </div>

        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          onChange={(e) => void handleFiles(e.target.files)}
        />
        <button
          type="button"
          className="cc-btn cc-btn-sm cc-ref-add-btn"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          {uploading
            ? ar
              ? "جاري الرفع..."
              : "Uploading..."
            : ar
              ? "+ إضافة صورة مرجعية"
              : "+ Add reference image"}
        </button>
      </div>

      {images.length > 0 ? (
        <div className="cc-ref-grid">
          {images.map((img) => (
            <div key={img.id} className="cc-ref-card">
              <img
                src={buildPreviewImageUrl(img.filePath)}
                alt={img.label}
                className="cc-ref-thumb"
              />
              <div className="cc-ref-meta">
                <span className="cc-ref-label" title={img.label}>
                  {img.label}
                </span>
                <div className="cc-ref-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-ref-action-btn"
                    onClick={() => setLightbox(img)}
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
          ))}
        </div>
      ) : (
        <p className="cc-empty-inline">
          {ar
            ? "أضف صوراً أو اسحبها هنا ليتّبعها GM قبل تشغيل الطيار الآلي وأثناء التطوير."
            : "Upload or drop reference images here so GM follows them before and during Autopilot."}
        </p>
      )}

      {lightbox ? (
        <div
          className="cc-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.label}
          onClick={() => setLightbox(null)}
        >
          <div className="cc-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="cc-row-between">
              <strong className="cc-card-title">{lightbox.label}</strong>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-lightbox-close"
                onClick={() => setLightbox(null)}
              >
                {ar ? "إغلاق" : "Close"}
              </button>
            </div>
            <img
              src={buildPreviewImageUrl(lightbox.filePath)}
              alt={lightbox.label}
              className="cc-lightbox-img"
            />
            <div className="cc-row-between">
              <span className="cc-meta-chip">{lightbox.mimeType}</span>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-danger"
                onClick={() => void handleDelete(lightbox.id)}
              >
                {ar ? "حذف الصورة" : "Delete image"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
