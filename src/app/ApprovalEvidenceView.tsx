import { useEffect, useMemo, useState } from "react";
import { UrlLink, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  buildEvidenceMediaUrl,
  buildEvidenceTextUrl,
} from "../shared/project-identity";
import {
  humanizeTechnicalText,
  resolveTextDir,
  type ApprovalPackage,
  type CriticVerdict,
  type EvidenceAttachment,
  type EvidenceItem,
  type ReviewLane,
  type TaskItem,
} from "../shared/ui-model";

type ApprovalEvidenceViewProps = {
  task: Pick<
    TaskItem,
    "id" | "projectId" | "criticVerdict" | "criticSummary" | "targetOutcome"
  >;
  evidence: readonly EvidenceItem[];
  subtaskCounts?: { done: number; total: number };
  reviewLane?: ReviewLane;
  isHold?: boolean;
  mode: "card" | "drawer";
  locale: "ar" | "en";
};

const PREVIEWABLE_TEXT_EXT_RE =
  /\.(?:md|markdown|txt|json|jsonl|log|patch|diff|csv|yml|yaml|xml|html)$/i;

const packageCache = new Map<string, ApprovalPackage>();

export function resetApprovalPackageCache(): void {
  packageCache.clear();
}

function formatBytes(sizeBytes: number | null): string | null {
  if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return null;
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  if (sizeBytes < 1024 * 1024 * 1024) return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildSeedPackage(
  task: ApprovalEvidenceViewProps["task"],
  evidence: readonly EvidenceItem[],
  subtaskCounts?: { done: number; total: number },
): ApprovalPackage {
  const seenKeys = new Set<string>();
  const attachments: EvidenceAttachment[] = [];
  const highlights: string[] = [];
  const caveats: string[] = [];
  for (const ev of evidence) {
    for (const att of ev.attachments ?? []) {
      const k = att.path ?? att.url ?? att.id;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      attachments.push(att);
    }
    for (const h of ev.highlights ?? []) {
      if (!highlights.includes(h)) highlights.push(h);
    }
    for (const c of ev.caveats ?? []) {
      if (!caveats.includes(c)) caveats.push(c);
    }
  }
  return {
    taskId: task.id,
    projectId: task.projectId,
    summary: task.criticSummary || evidence[0]?.summary || task.targetOutcome || "",
    criticVerdict: task.criticVerdict,
    criticSummary: task.criticSummary,
    highlights: highlights.slice(0, 8),
    caveats: caveats.slice(0, 6),
    attachments: attachments.slice(0, 24),
    workerReplyExcerpt: "",
    diffSummary: null,
    subtaskCounts: subtaskCounts ?? { done: 0, total: 0 },
    evidenceCount: evidence.length,
  };
}

function fileIconLabel(att: EvidenceAttachment): string {
  const name = (att.path ?? att.label).toLowerCase();
  if (att.kind === "image") return "IMG";
  if (att.kind === "video") return "VID";
  if (att.kind === "link") return "URL";
  if (/\.apk$|\.aab$/.test(name)) return "APK";
  if (/\.zip$|\.7z$|\.tar\.gz$/.test(name)) return "ZIP";
  if (/\.patch$|\.diff$/.test(name)) return "DIFF";
  if (/\.json$|\.jsonl$/.test(name)) return "JSON";
  if (/\.md$|\.markdown$/.test(name)) return "MD";
  if (/\.log$|\.txt$/.test(name)) return "LOG";
  if (/\.pdf$/.test(name)) return "PDF";
  return "FILE";
}

function criticLabel(
  verdict: CriticVerdict,
  ar: boolean,
  reviewLane?: ReviewLane,
  isHold?: boolean,
): { text: string; className: string } | null {
  if (
    reviewLane === "gm_review" ||
    reviewLane === "executive_review" ||
    (isHold && verdict === "escalate_owner")
  ) {
    return {
      text: ar ? "تحت مراجعة GM" : "Under GM review",
      className: "cc-pill cc-stage-gm-review",
    };
  }
  if (verdict === "pass") {
    return { text: ar ? "Critic: اجتاز" : "Critic: Pass", className: "cc-pill cc-stage-done" };
  }
  if (verdict === "revise") {
    return { text: ar ? "Critic: يحتاج تعديل" : "Critic: Revise", className: "cc-pill cc-stage-review" };
  }
  if (verdict === "escalate_owner") {
    return { text: ar ? "Critic: يحتاج قرارك" : "Critic: Needs you", className: "cc-pill cc-stage-review" };
  }
  return null;
}

/**
 * Displays rich, actionable approval evidence directly inside Focus cards (`mode="card"`)
 * and `ReviewDrawer -> الملخّص` (`mode="drawer"`):
 * - Verification highlights + explicit caveats / HOLD warnings
 * - Live image thumbnail gallery with full-screen Lightbox (+ prev/next)
 * - Inline playable HTML5 video previews with HTTP 206 streaming
 * - Clickable report text previews (`GET /evidence-text`) and safe Explorer reveal for APKs/files
 * - Soft non-blocking notice when no visual/file attachments are present (policy 2A)
 */
export function ApprovalEvidenceView({
  task,
  evidence,
  subtaskCounts,
  reviewLane,
  isHold,
  mode,
  locale,
}: ApprovalEvidenceViewProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const cacheKey = `${task.id}:${evidence.length}:${task.criticVerdict}`;
  const seed = useMemo(
    () => buildSeedPackage(task, evidence, subtaskCounts),
    [task, evidence, subtaskCounts],
  );

  const [pkg, setPkg] = useState<ApprovalPackage>(
    () => packageCache.get(cacheKey) ?? seed,
  );
  const [loading, setLoading] = useState(false);
  const [mediaLightboxIdx, setMediaLightboxIdx] = useState<number | null>(null);
  const [textModal, setTextModal] = useState<{
    title: string;
    path: string;
    content: string;
    truncated: boolean;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [failedMedia, setFailedMedia] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const cached = packageCache.get(cacheKey);
    if (cached) {
      setPkg(cached);
      return;
    }
    setPkg(seed);
    let cancelled = false;
    setLoading(true);
    void rpc
      .call("getTaskApprovalPackage", { taskId: task.id })
      .then((res) => {
        packageCache.set(cacheKey, res.package);
        if (!cancelled) setPkg(res.package);
      })
      .catch(() => {
        // Keep seed snapshot silently if host offline or unavailable in tests.
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, rpc, seed, task.id]);

  useEffect(() => {
    if (mediaLightboxIdx === null && !textModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMediaLightboxIdx(null);
        setTextModal(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mediaLightboxIdx, textModal]);

  const images = pkg.attachments.filter((a) => a.kind === "image" && (a.path || a.url));
  const videos = pkg.attachments.filter((a) => a.kind === "video" && (a.path || a.url));
  const reports = pkg.attachments.filter((a) => a.kind === "report" && a.path);
  const files = pkg.attachments.filter((a) => a.kind === "file" && a.path);
  const links = pkg.attachments.filter((a) => a.kind === "link" && a.url);
  const visualMedia = [...images, ...videos];

  const maxHighlights = mode === "card" ? 3 : 6;
  const maxCaveats = mode === "card" ? 2 : 5;
  const visibleHighlights = pkg.highlights.slice(0, maxHighlights);
  const visibleCaveats = pkg.caveats.slice(0, maxCaveats);
  const hasAnyAttachment = pkg.attachments.length > 0;
  const cMeta = criticLabel(pkg.criticVerdict, ar, reviewLane, isHold);
  const humanizedSummary = humanizeTechnicalText(pkg.summary, ar).plain;

  const handleOpenOrReveal = async (filePath: string, reveal = false) => {
    try {
      const res = await rpc.call("openEvidenceAsset", { path: filePath, reveal });
      if (!res.ok) {
        toast.error(
          res.error ??
            (ar ? "تعذّر فتح الملف المحلي" : "Could not open local asset"),
        );
        return;
      }
      toast.success(
        res.action === "reveal"
          ? ar
            ? "تم فتح موقع الملف في المجلد"
            : "Revealed file in folder"
          : ar
            ? "تم فتح الملف"
            : "File opened",
      );
    } catch {
      toast.error(ar ? "تعذّر فتح الملف المحلي" : "Could not open local asset");
    }
  };

  const handlePreviewText = async (att: EvidenceAttachment) => {
    if (!att.path) return;
    setTextModal({
      title: att.label,
      path: att.path,
      content: "",
      truncated: false,
      loading: true,
      error: null,
    });
    try {
      const res = await fetch(buildEvidenceTextUrl(att.path));
      const data = (await res.json()) as {
        ok?: boolean;
        text?: string;
        truncated?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setTextModal((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                error: data.error ?? (ar ? "تعذّر قراءة التقرير" : "Could not read report"),
              }
            : null,
        );
        return;
      }
      setTextModal((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              content: data.text ?? "",
              truncated: Boolean(data.truncated),
            }
          : null,
      );
    } catch {
      setTextModal((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              error: ar ? "تعذّر الاتصال بخادم المعاينة" : "Preview request failed",
            }
          : null,
      );
    }
  };

  const mediaSrc = (att: EvidenceAttachment) =>
    att.path ? buildEvidenceMediaUrl(att.path) : att.url ?? "";

  return (
    <div className={`cc-ev-pkg cc-ev-pkg-${mode}`}>
      {/* Critic / Summary Banner */}
      {pkg.summary && (mode === "drawer" || (visibleHighlights.length === 0 && visibleCaveats.length === 0)) ? (
        <div className="cc-ev-summary-block">
          <div className="cc-row-between">
            <span className="cc-label">
              {mode === "drawer"
                ? ar ? "الملخّص التنفيذي" : "Executive summary"
                : ar ? "ملخّص الدليل" : "Evidence summary"}
            </span>
            {cMeta ? (
              <span className={cMeta.className}>
                {cMeta.text}
              </span>
            ) : null}
          </div>
          <p className="cc-hero-goal-text" dir={resolveTextDir(humanizedSummary, locale)}>
            {humanizedSummary}
          </p>
        </div>
      ) : null}

      {/* Caveats / HOLD Warning Strip */}
      {visibleCaveats.length > 0 ? (
        <div className="cc-caveat-banner" role="note">
          <span className="cc-caveat-title">
            {ar ? "تنبيهات وتحفّظات قبل الاعتماد" : "Caveats & warnings"}
          </span>
          <ul className="cc-ev-list">
            {visibleCaveats.map((c, idx) => {
              const plain = humanizeTechnicalText(c, ar).plain;
              return (
                <li key={idx} dir={resolveTextDir(plain, locale)}>{plain}</li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* Verification Highlights */}
      {visibleHighlights.length > 0 ? (
        <div className="cc-ev-block">
          <span className="cc-label">
            {ar ? "ما تم إنجازه والتحقق منه" : "Verified highlights"}
          </span>
          <ul className="cc-ev-list">
            {visibleHighlights.map((h, idx) => {
              const plain = humanizeTechnicalText(h, ar).plain;
              return (
                <li key={idx} dir={resolveTextDir(plain, locale)}>{plain}</li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* Visual Evidence: Images & Videos */}
      {visualMedia.length > 0 ? (
        <div className="cc-ev-block">
          <span className="cc-label cc-ltr-num">
            {ar
              ? `الأدلة البصرية (${images.length > 0 ? `صور: ${images.length}` : ""}${images.length > 0 && videos.length > 0 ? " · " : ""}${videos.length > 0 ? `فيديو: ${videos.length}` : ""})`
              : `Visual evidence (${images.length} img, ${videos.length} vid)`}
          </span>
          <div className={`cc-ev-media-grid cc-ev-media-grid-${mode}`}>
            {visualMedia.map((att, idx) => {
              const src = mediaSrc(att);
              const isBroken = Boolean(failedMedia[att.id]);
              if (att.kind === "video") {
                return (
                  <figure key={att.id} className="cc-ev-media-card cc-ev-video-card">
                    {!isBroken && src ? (
                      <video
                        controls
                        preload="metadata"
                        src={src}
                        className="cc-ev-video"
                        onError={() =>
                          setFailedMedia((prev) => ({ ...prev, [att.id]: true }))
                        }
                      />
                    ) : (
                      <div className="cc-ev-media-fallback">
                        <span>{ar ? "تعذّرت معاينة الفيديو" : "Video preview unavailable"}</span>
                      </div>
                    )}
                    <figcaption className="cc-ev-media-caption">
                      <span className="cc-ev-media-label" dir="auto">{att.label}</span>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-ev-mini-btn"
                        onClick={() => setMediaLightboxIdx(idx)}
                      >
                        {ar ? "تكبير" : "Expand"}
                      </button>
                    </figcaption>
                  </figure>
                );
              }
              return (
                <figure key={att.id} className="cc-ev-media-card">
                  {!isBroken && src ? (
                    <button
                      type="button"
                      className="cc-ev-thumb-btn"
                      aria-label={ar ? `تكبير صورة ${att.label}` : `Open ${att.label}`}
                      onClick={() => setMediaLightboxIdx(idx)}
                    >
                      <img
                        src={src}
                        alt={att.label}
                        className="cc-ev-thumb"
                        loading="lazy"
                        onError={() =>
                          setFailedMedia((prev) => ({ ...prev, [att.id]: true }))
                        }
                      />
                    </button>
                  ) : (
                    <div className="cc-ev-media-fallback">
                      <span>{ar ? "تعذّر عرض الصورة" : "Image unavailable"}</span>
                    </div>
                  )}
                  <figcaption className="cc-ev-media-caption">
                    <span className="cc-ev-media-label" dir="auto">{att.label}</span>
                    {att.path ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-ev-mini-btn"
                        onClick={() => void handleOpenOrReveal(att.path!, true)}
                      >
                        {ar ? "المجلد" : "Folder"}
                      </button>
                    ) : null}
                  </figcaption>
                </figure>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Deliverable Files, Reports & External Links (collapsed in card mode per Decision 3. أ) */}
      {reports.length > 0 || files.length > 0 || links.length > 0 ? (() => {
        const techCount = reports.length + files.length + links.length;
        const assetList = (
          <div className="cc-asset-list">
            {[...files, ...reports].map((att) => {
              const sizeStr = formatBytes(att.sizeBytes);
              const canPreview = Boolean(
                att.path &&
                  (att.kind === "report" || PREVIEWABLE_TEXT_EXT_RE.test(att.path)),
              );
              return (
                <div key={att.id} className="cc-asset-chip">
                  <span className={`cc-asset-kind cc-asset-kind-${att.kind}`} dir="ltr">
                    {fileIconLabel(att)}
                  </span>
                  <div className="cc-asset-meta">
                    <span className="cc-asset-name" dir={resolveTextDir(att.label, locale)}>{att.label}</span>
                    {sizeStr ? (
                      <span className="cc-asset-size cc-ltr-num">{sizeStr}</span>
                    ) : null}
                  </div>
                  <div className="cc-row-actions">
                    {canPreview && att.path ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-ev-mini-btn"
                        onClick={() => void handlePreviewText(att)}
                      >
                        {ar ? "معاينة" : "Preview"}
                      </button>
                    ) : null}
                    {att.path ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-ev-mini-btn"
                        onClick={() => void handleOpenOrReveal(att.path!, true)}
                      >
                        {ar ? "كشف بالمجلد" : "Reveal"}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
            {links.map((att) => (
              <div key={att.id} className="cc-asset-chip">
                <span className="cc-asset-kind cc-asset-kind-link" dir="ltr">URL</span>
                <div className="cc-asset-meta">
                  <UrlLink href={att.url!} className="cc-site-link">
                    {att.label}
                  </UrlLink>
                </div>
              </div>
            ))}
          </div>
        );
        if (mode === "card" || techCount > 3) {
          return (
            <details className="cc-tech-evidence-details">
              <summary className="cc-label cc-tech-evidence-summary">
                {ar ? (
                  <>
                    تفاصيل وملفات تقنية للمطورين (<span className="cc-ltr-num">{techCount}</span>)
                  </>
                ) : (
                  <>
                    Developer technical evidence (<span className="cc-ltr-num">{techCount}</span>)
                  </>
                )}
              </summary>
              <div className="cc-tech-evidence-body">{assetList}</div>
            </details>
          );
        }
        return (
          <div className="cc-ev-block">
            <span className="cc-label">
              {ar ? (
                <>
                  الملفات والتقارير المرفقة (<span className="cc-ltr-num">{techCount}</span>)
                </>
              ) : (
                <>
                  Attached files &amp; reports (<span className="cc-ltr-num">{techCount}</span>)
                </>
              )}
            </span>
            {assetList}
          </div>
        );
      })() : null}

      {/* Soft non-blocking evidence hint (Policy 2A) + Quick metrics strip */}
      <div className="cc-ev-meta-strip">
        {pkg.diffSummary ? (
          <span className="cc-meta-chip cc-ltr-num">
            {ar
              ? `Git: ${pkg.diffSummary.fileCount} ملف (+${pkg.diffSummary.additions} / -${pkg.diffSummary.deletions})`
              : `Git: ${pkg.diffSummary.fileCount} files (+${pkg.diffSummary.additions} / -${pkg.diffSummary.deletions})`}
          </span>
        ) : null}
        {pkg.subtaskCounts.total > 0 ? (
          <span className="cc-meta-chip cc-ltr-num">
            {ar
              ? `فرعية: ${pkg.subtaskCounts.done}/${pkg.subtaskCounts.total}`
              : `Subtasks: ${pkg.subtaskCounts.done}/${pkg.subtaskCounts.total}`}
          </span>
        ) : null}
        {loading ? (
          <span className="cc-meta-chip">
            {ar ? "يجلب المرفقات..." : "Loading evidence..."}
          </span>
        ) : !hasAnyAttachment ? (
          <span className="cc-ev-soft-note">
            {ar
              ? "لا توجد صور أو ملفات مرفقة بعد — يمكنك الاعتماد أو طلب إرفاق دليل"
              : "No visual/file attachments yet — you may approve or request evidence"}
          </span>
        ) : null}
      </div>

      {/* Fullscreen Media Lightbox (Images + Videos) */}
      {mediaLightboxIdx !== null && visualMedia[mediaLightboxIdx] ? (() => {
        const active = visualMedia[mediaLightboxIdx]!;
        const src = mediaSrc(active);
        return (
          <div
            className="cc-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={active.label}
            onClick={() => setMediaLightboxIdx(null)}
          >
            <div className="cc-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
              <div className="cc-row-between">
                <div className="cc-chip-row">
                  <strong className="cc-card-title" dir="auto">{active.label}</strong>
                  <span className="cc-meta-chip cc-ltr-num">
                    {mediaLightboxIdx + 1}/{visualMedia.length}
                  </span>
                </div>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-lightbox-close"
                  onClick={() => setMediaLightboxIdx(null)}
                >
                  {ar ? "إغلاق" : "Close"}
                </button>
              </div>

              {active.kind === "video" ? (
                <video controls autoPlay src={src} className="cc-lightbox-video" />
              ) : (
                <img src={src} alt={active.label} className="cc-lightbox-img" />
              )}

              <div className="cc-row-between">
                <div className="cc-row-actions">
                  {visualMedia.length > 1 ? (
                    <>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() =>
                          setMediaLightboxIdx(
                            (mediaLightboxIdx - 1 + visualMedia.length) % visualMedia.length,
                          )
                        }
                      >
                        {ar ? "السابق" : "Prev"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() =>
                          setMediaLightboxIdx((mediaLightboxIdx + 1) % visualMedia.length)
                        }
                      >
                        {ar ? "التالي" : "Next"}
                      </button>
                    </>
                  ) : null}
                </div>
                {active.path ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    onClick={() => void handleOpenOrReveal(active.path!, true)}
                  >
                    {ar ? "فتح الموقع في المجلد" : "Reveal in folder"}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        );
      })() : null}

      {/* Text Report Preview Modal */}
      {textModal ? (
        <div
          className="cc-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={textModal.title}
          onClick={() => setTextModal(null)}
        >
          <div className="cc-lightbox-dialog cc-text-preview-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="cc-row-between">
              <strong className="cc-card-title" dir="auto">{textModal.title}</strong>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-lightbox-close"
                onClick={() => setTextModal(null)}
              >
                {ar ? "إغلاق" : "Close"}
              </button>
            </div>
            <span className="cc-meta-chip cc-path-chip" dir="ltr">{textModal.path}</span>
            {textModal.loading ? (
              <p className="cc-empty-inline">{ar ? "جاري قراءة التقرير..." : "Loading report..."}</p>
            ) : textModal.error ? (
              <p className="cc-alert-box">{textModal.error}</p>
            ) : (
              <pre className="cc-text-preview-pre" dir="auto">
                {textModal.content}
                {textModal.truncated ? (ar ? "\n\n... (تم اختصار بقية الملف)" : "\n\n... (truncated)") : ""}
              </pre>
            )}
            <div className="cc-row-between">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => void handleOpenOrReveal(textModal.path, true)}
              >
                {ar ? "كشف بالمجلد" : "Reveal in folder"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() => void handleOpenOrReveal(textModal.path, false)}
              >
                {ar ? "فتح بالتطبيق الافتراضي" : "Open file"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
