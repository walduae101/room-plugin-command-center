import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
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

function isSafeExternalUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname));
  } catch {
    return false;
  }
}

const MAX_PACKAGE_CACHE_ENTRIES = 100;
const packageCache = new Map<string, ApprovalPackage>();

function storeApprovalPackage(taskId: string, key: string, pkg: ApprovalPackage): void {
  for (const existingKey of Array.from(packageCache.keys())) {
    if (existingKey.startsWith(`${taskId}:`) && existingKey !== key) {
      packageCache.delete(existingKey);
    }
  }
  packageCache.delete(key);
  while (packageCache.size >= MAX_PACKAGE_CACHE_ENTRIES) {
    const oldest = packageCache.keys().next().value;
    if (!oldest) break;
    packageCache.delete(oldest);
  }
  packageCache.set(key, pkg);
}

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
  const evidenceSig = evidence
    .map(
      (e) =>
        `${e.id}:${e.attachments?.length ?? 0}:${e.highlights?.length ?? 0}:${e.caveats?.length ?? 0}`,
    )
    .join("|");
  const subSig = `${subtaskCounts?.done ?? 0}/${subtaskCounts?.total ?? 0}`;
  const summarySig = (task.criticSummary ?? "").slice(0, 80);
  const cacheKey = `${task.id}:${evidenceSig}:${task.criticVerdict}:${subSig}:${summarySig}`;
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
  const [failedMedia, setFailedMedia] = useState<
    Record<string, { reason: "not_found" | "forbidden" | "network" | "unknown" }>
  >({});
  const [retryCountById, setRetryCountById] = useState<Record<string, number>>({});
  const [lightboxZoomed, setLightboxZoomed] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [compareBeforeIdx, setCompareBeforeIdx] = useState(0);
  const [compareAfterIdx, setCompareAfterIdx] = useState(1);
  const [compareSplitPct, setCompareSplitPct] = useState(50);
  const mountedRef = useRef(true);
  const headTokenByIdRef = useRef<Record<string, number>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
        storeApprovalPackage(task.id, cacheKey, res.package);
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

  const attResetSig = pkg.attachments
    .map((a) => `${a.id}:${a.path ?? a.url ?? ""}`)
    .join("|");

  useEffect(() => {
    setFailedMedia({});
    setRetryCountById({});
    setMediaLightboxIdx(null);
    setLightboxZoomed(false);
    setCompareMode(false);
  }, [task.id, attResetSig]);

  const images = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "image" && (a.path || isSafeExternalUrl(a.url))),
    [pkg.attachments],
  );
  const videos = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "video" && (a.path || isSafeExternalUrl(a.url))),
    [pkg.attachments],
  );
  const reports = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "report" && a.path),
    [pkg.attachments],
  );
  const files = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "file" && a.path),
    [pkg.attachments],
  );
  const links = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "link" && isSafeExternalUrl(a.url)),
    [pkg.attachments],
  );
  const visualMedia = useMemo(() => [...images, ...videos], [images, videos]);

  const openCompareMode = (currentVisualIdx: number) => {
    if (images.length < 2) return;
    const namedBefore = images.findIndex((img) =>
      /(?:^|[^a-z])(?:before|baseline|prev|previous|old|قبل)(?:[^a-z]|$)/i.test(
        `${img.label} ${img.path ?? ""}`,
      ),
    );
    const namedAfter = images.findIndex((img) =>
      /(?:^|[^a-z])(?:after|new|fixed|final|current|بعد)(?:[^a-z]|$)/i.test(
        `${img.label} ${img.path ?? ""}`,
      ),
    );
    if (namedBefore >= 0 && namedAfter >= 0 && namedBefore !== namedAfter) {
      setCompareBeforeIdx(namedBefore);
      setCompareAfterIdx(namedAfter);
    } else {
      const clampedCurrent = Math.max(0, Math.min(images.length - 1, currentVisualIdx));
      const before = clampedCurrent > 0 ? clampedCurrent - 1 : 0;
      const after = clampedCurrent > 0 ? clampedCurrent : 1;
      setCompareBeforeIdx(before);
      setCompareAfterIdx(after);
    }
    setCompareSplitPct(50);
    setLightboxZoomed(false);
    setCompareMode(true);
  };

  useEffect(() => {
    if (mediaLightboxIdx === null && !textModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMediaLightboxIdx(null);
        setLightboxZoomed(false);
        setCompareMode(false);
        setTextModal(null);
        return;
      }
      if (mediaLightboxIdx === null || visualMedia.length === 0) return;
      if (compareMode && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        const delta = ar ? (e.key === "ArrowLeft" ? 5 : -5) : (e.key === "ArrowRight" ? 5 : -5);
        setCompareSplitPct((p) => Math.max(0, Math.min(100, p + delta)));
        return;
      }
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        if (visualMedia.length <= 1) return;
        e.preventDefault();
        const goNext = ar ? e.key === "ArrowLeft" : e.key === "ArrowRight";
        setLightboxZoomed(false);
        setMediaLightboxIdx((prev) => {
          if (prev === null) return null;
          return goNext
            ? (prev + 1) % visualMedia.length
            : (prev - 1 + visualMedia.length) % visualMedia.length;
        });
        return;
      }
      if ((e.key === "z" || e.key === "Z") && visualMedia[mediaLightboxIdx]?.kind === "image") {
        setLightboxZoomed((z) => !z);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ar, compareMode, mediaLightboxIdx, textModal, visualMedia]);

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

  const mediaSrc = (att: EvidenceAttachment) => {
    if (!att.path) {
      return isSafeExternalUrl(att.url) ? att.url! : "";
    }
    const base = buildEvidenceMediaUrl(att.path);
    const retry = retryCountById[att.id] ?? 0;
    return retry > 0 ? `${base}&r=${retry}` : base;
  };

  const failureReasonLabel = (
    reason: "not_found" | "forbidden" | "network" | "unknown",
    kind: "image" | "video",
  ): string => {
    if (reason === "not_found") {
      return ar ? "الملف غير موجود على القرص" : "File missing on disk";
    }
    if (reason === "forbidden") {
      return ar ? "الوصول للملف محظور أمنياً" : "Access blocked by path policy";
    }
    if (reason === "network") {
      return ar ? "تعذّر الاتصال بخادم المعاينة" : "Preview request failed";
    }
    if (kind === "video") {
      return ar ? "تعذّرت معاينة الفيديو" : "Video preview unavailable";
    }
    return ar ? "تعذّر تحميل الصورة" : "Image preview unavailable";
  };

  const handleMediaError = (att: EvidenceAttachment, src: string) => {
    setFailedMedia((prev) => ({
      ...prev,
      [att.id]: prev[att.id] ?? { reason: "unknown" },
    }));
    if (!src || !att.path || typeof fetch !== "function") return;
    const token = (headTokenByIdRef.current[att.id] ?? 0) + 1;
    headTokenByIdRef.current[att.id] = token;
    void fetch(src, { method: "HEAD" })
      .then((res) => {
        if (!mountedRef.current || headTokenByIdRef.current[att.id] !== token) return;
        const nextReason: "not_found" | "forbidden" | "network" | "unknown" =
          res.status === 404
            ? "not_found"
            : res.status === 403
              ? "forbidden"
              : res.ok
                ? "unknown"
                : "network";
        setFailedMedia((prev) =>
          prev[att.id] ? { ...prev, [att.id]: { reason: nextReason } } : prev,
        );
      })
      .catch(() => {
        if (!mountedRef.current || headTokenByIdRef.current[att.id] !== token) return;
        setFailedMedia((prev) =>
          prev[att.id] ? { ...prev, [att.id]: { reason: "network" } } : prev,
        );
      });
  };

  const handleRetryMedia = (attId: string) => {
    setFailedMedia((prev) => {
      if (!(attId in prev)) return prev;
      const next = { ...prev };
      delete next[attId];
      return next;
    });
    setRetryCountById((prev) => ({ ...prev, [attId]: (prev[attId] ?? 0) + 1 }));
  };

  const renderFallback = (att: EvidenceAttachment, className: string) => {
    const fail = failedMedia[att.id] ?? { reason: "unknown" as const };
    const mediaKind = att.kind === "video" ? "video" : "image";
    return (
      <div className={className} role="status">
        <span className="cc-ev-fallback-title">
          {mediaKind === "video"
            ? ar
              ? "تعذّرت معاينة الفيديو"
              : "Video unavailable"
            : ar
              ? "تعذّر عرض الصورة"
              : "Image unavailable"}
        </span>
        <span className="cc-ev-fallback-reason">
          {failureReasonLabel(fail.reason, mediaKind)}
        </span>
        <button
          type="button"
          className="cc-btn cc-btn-sm cc-ev-mini-btn"
          onClick={() => handleRetryMedia(att.id)}
        >
          {ar ? "إعادة المحاولة" : "Retry"}
        </button>
      </div>
    );
  };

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
          <span className="cc-label">
            {ar ? (
              <>
                الأدلة البصرية (
                {images.length > 0 ? (
                  <>
                    صور: <span className="cc-ltr-num">{images.length}</span>
                  </>
                ) : null}
                {images.length > 0 && videos.length > 0 ? "، " : null}
                {videos.length > 0 ? (
                  <>
                    فيديو: <span className="cc-ltr-num">{videos.length}</span>
                  </>
                ) : null}
                )
              </>
            ) : (
              <>
                Visual evidence (<span className="cc-ltr-num">{images.length}</span> img,{" "}
                <span className="cc-ltr-num">{videos.length}</span> vid)
              </>
            )}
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
                        onError={() => handleMediaError(att, src)}
                      />
                    ) : (
                      renderFallback(att, "cc-ev-media-fallback")
                    )}
                    <figcaption className="cc-ev-media-caption">
                      <span className="cc-ev-media-label" dir="auto">{att.label}</span>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-ev-mini-btn"
                        onClick={() => {
                          setLightboxZoomed(false);
                          setMediaLightboxIdx(idx);
                        }}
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
                      onClick={() => {
                        setLightboxZoomed(false);
                        setMediaLightboxIdx(idx);
                      }}
                    >
                      <img
                        src={src}
                        alt={att.label}
                        className="cc-ev-thumb"
                        loading="lazy"
                        onError={() => handleMediaError(att, src)}
                      />
                      <span className="cc-ev-thumb-zoom-hint" aria-hidden="true">
                        {ar ? "تكبير" : "Expand"}
                      </span>
                    </button>
                  ) : (
                    renderFallback(att, "cc-ev-media-fallback")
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
          <span className="cc-meta-chip">
            <span dir="ltr">
              <bdi dir="ltr">Git</bdi>:
            </span>{" "}
            <span className="cc-ltr-num">{pkg.diffSummary.fileCount}</span>{" "}
            {ar ? "ملف" : "files"}{" "}
            <span className="cc-ltr-num">
              (+{pkg.diffSummary.additions} / -{pkg.diffSummary.deletions})
            </span>
          </span>
        ) : null}
        {pkg.subtaskCounts.total > 0 ? (
          <span className="cc-meta-chip">
            {ar ? "فرعية: " : "Subtasks: "}
            <span className="cc-ltr-num">
              {pkg.subtaskCounts.done}/{pkg.subtaskCounts.total}
            </span>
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

      {/* Fullscreen Media Lightbox (Images + Videos) via Portal */}
      {(() => {
        if (mediaLightboxIdx === null || !visualMedia[mediaLightboxIdx]) return null;
        const active = visualMedia[mediaLightboxIdx]!;
        const src = mediaSrc(active);
        const activeFailed = Boolean(failedMedia[active.id]);
        const activeSize = formatBytes(active.sizeBytes);
        const node = (
          <div
            className="cc-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={active.label}
            dir={ar ? "rtl" : "ltr"}
            onClick={() => {
              setMediaLightboxIdx(null);
              setLightboxZoomed(false);
            }}
          >
            <div
              className="cc-lightbox-dialog cc-lightbox-dialog-wide"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="cc-row-between">
                <div className="cc-chip-row">
                  <strong className="cc-card-title" dir="auto">{active.label}</strong>
                  <span className="cc-meta-chip cc-ltr-num">
                    {mediaLightboxIdx + 1}/{visualMedia.length}
                  </span>
                  {activeSize ? (
                    <span className="cc-meta-chip cc-ltr-num">{activeSize}</span>
                  ) : null}
                </div>
                <div className="cc-row-actions">
                  {images.length >= 2 ? (
                    <button
                      type="button"
                      className={`cc-btn cc-btn-sm${compareMode ? " cc-btn-primary" : ""}`}
                      aria-pressed={compareMode}
                      onClick={() => {
                        if (compareMode) {
                          setCompareMode(false);
                        } else {
                          openCompareMode(mediaLightboxIdx);
                        }
                      }}
                    >
                      {ar ? "مقارنة قبل / بعد" : "Compare Before / After"}
                    </button>
                  ) : null}
                  {!compareMode && active.kind === "image" && !activeFailed ? (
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
                      setMediaLightboxIdx(null);
                      setLightboxZoomed(false);
                      setCompareMode(false);
                    }}
                  >
                    {ar ? "إغلاق" : "Close"}
                  </button>
                </div>
              </div>

              {compareMode && images.length >= 2 ? (() => {
                const beforeImg = images[compareBeforeIdx] ?? images[0]!;
                const afterImg = images[compareAfterIdx] ?? images[1] ?? images[0]!;
                const beforeSrc = mediaSrc(beforeImg);
                const afterSrc = mediaSrc(afterImg);
                const clipValue = ar
                  ? `inset(0 0 0 ${100 - compareSplitPct}%)`
                  : `inset(0 ${100 - compareSplitPct}% 0 0)`;
                const dividerPosStyle = ar
                  ? { insetInlineStart: `${compareSplitPct}%` }
                  : { left: `${compareSplitPct}%` };
                return (
                  <div className="cc-diff-wrap">
                    <div className="cc-diff-pickers">
                      <label className="cc-field-inline">
                        <span className="cc-meta-chip">{ar ? "قبل" : "Before"}</span>
                        <select
                          className="cc-select cc-diff-select"
                          aria-label={ar ? "اختر صورة قبل" : "Select before image"}
                          value={String(compareBeforeIdx)}
                          onChange={(e) => setCompareBeforeIdx(Number(e.target.value))}
                        >
                          {images.map((im, i) => (
                            <option key={im.id} value={String(i)}>
                              {i + 1}. {im.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="cc-field-inline">
                        <span className="cc-meta-chip">{ar ? "بعد" : "After"}</span>
                        <select
                          className="cc-select cc-diff-select"
                          aria-label={ar ? "اختر صورة بعد" : "Select after image"}
                          value={String(compareAfterIdx)}
                          onChange={(e) => setCompareAfterIdx(Number(e.target.value))}
                        >
                          {images.map((im, i) => (
                            <option key={im.id} value={String(i)}>
                              {i + 1}. {im.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div
                      className="cc-diff-stage"
                      onPointerDown={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (rect.width <= 0) return;
                        const rel = ar
                          ? ((rect.right - e.clientX) / rect.width) * 100
                          : ((e.clientX - rect.left) / rect.width) * 100;
                        setCompareSplitPct(Math.max(0, Math.min(100, Math.round(rel))));
                      }}
                    >
                      <img
                        src={afterSrc}
                        alt={afterImg.label}
                        className="cc-diff-img cc-diff-img-after"
                        draggable={false}
                      />
                      <img
                        src={beforeSrc}
                        alt={beforeImg.label}
                        className="cc-diff-img cc-diff-img-before"
                        style={{ clipPath: clipValue }}
                        draggable={false}
                      />
                      <span className="cc-diff-badge cc-diff-badge-before">
                        {ar ? "قبل" : "Before"}
                      </span>
                      <span className="cc-diff-badge cc-diff-badge-after">
                        {ar ? "بعد" : "After"}
                      </span>
                      <div className="cc-diff-divider" style={dividerPosStyle} aria-hidden="true">
                        <span className="cc-diff-handle">⇄</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={compareSplitPct}
                        aria-label={ar ? "مؤشر مقارنة قبل وبعد" : "Before and after comparison slider"}
                        className="cc-diff-range"
                        onChange={(e) => setCompareSplitPct(Number(e.target.value))}
                      />
                    </div>
                  </div>
                );
              })() : (
              <div
                className={
                  lightboxZoomed && active.kind === "image"
                    ? "cc-lightbox-stage cc-lightbox-stage-zoomed"
                    : "cc-lightbox-stage"
                }
              >
                {activeFailed || !src ? (
                  renderFallback(active, "cc-lightbox-fallback")
                ) : active.kind === "video" ? (
                  <video
                    controls
                    autoPlay
                    src={src}
                    className="cc-lightbox-video"
                    onError={() => handleMediaError(active, src)}
                  />
                ) : (
                  <img
                    src={src}
                    alt={active.label}
                    className={
                      lightboxZoomed
                        ? "cc-lightbox-img cc-lightbox-img-zoomed"
                        : "cc-lightbox-img"
                    }
                    onClick={() => setLightboxZoomed((z) => !z)}
                    onError={() => handleMediaError(active, src)}
                  />
                )}
              </div>
              )}

              {visualMedia.length > 1 ? (
                <div
                  className="cc-lightbox-filmstrip"
                  role="tablist"
                  aria-label={ar ? "شريط الأدلة البصرية" : "Visual evidence thumbnails"}
                >
                  {visualMedia.map((item, i) => {
                    const thumbSrc = mediaSrc(item);
                    const isActive = i === mediaLightboxIdx;
                    const itemBroken = Boolean(failedMedia[item.id]);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        aria-current={isActive ? "true" : undefined}
                        aria-label={item.label}
                        className={
                          isActive
                            ? "cc-lightbox-filmstrip-btn cc-lightbox-filmstrip-active"
                            : "cc-lightbox-filmstrip-btn"
                        }
                        onClick={() => {
                          setLightboxZoomed(false);
                          setMediaLightboxIdx(i);
                        }}
                      >
                        {item.kind === "video" ? (
                          <span className="cc-lightbox-filmstrip-badge" dir="ltr">VID</span>
                        ) : itemBroken || !thumbSrc ? (
                          <span className="cc-lightbox-filmstrip-badge" dir="ltr">!</span>
                        ) : (
                          <img
                            src={thumbSrc}
                            alt=""
                            className="cc-lightbox-filmstrip-img"
                            onError={() => handleMediaError(item, thumbSrc)}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : null}

              <div className="cc-row-between">
                <div className="cc-row-actions">
                  {visualMedia.length > 1 ? (
                    <>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setLightboxZoomed(false);
                          setMediaLightboxIdx(
                            (mediaLightboxIdx - 1 + visualMedia.length) % visualMedia.length,
                          );
                        }}
                      >
                        {ar ? "السابق" : "Prev"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setLightboxZoomed(false);
                          setMediaLightboxIdx((mediaLightboxIdx + 1) % visualMedia.length);
                        }}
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
        return typeof document !== "undefined" ? createPortal(node, document.body) : node;
      })()}

      {/* Text Report Preview Modal via Portal */}
      {(() => {
        if (!textModal) return null;
        const node = (
          <div
            className="cc-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={textModal.title}
            dir={ar ? "rtl" : "ltr"}
            onClick={() => setTextModal(null)}
          >
            <div
              className="cc-lightbox-dialog cc-text-preview-dialog"
              onClick={(e) => e.stopPropagation()}
            >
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
        );
        return typeof document !== "undefined" ? createPortal(node, document.body) : node;
      })()}
    </div>
  );
}
