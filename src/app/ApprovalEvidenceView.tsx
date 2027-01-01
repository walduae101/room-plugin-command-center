import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent, type TouchEvent } from "react";
import { UrlLink, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import {
  buildEvidenceMediaUrl,
  buildEvidenceTextUrl,
} from "../shared/project-identity";
import { cutAtWord } from "../shared/cut-text";
import { AGENT_LIMITS, SHOWN } from "../shared/field-limits";
import { webAddress } from "../shared/web-address";
import { mediaFailure, MediaFallback, OutsideMedia, type MediaFailure } from "./CardMedia";
import { ReportMarkdown } from "./InteractiveThreadChat";
import { useFilePreview } from "./local-files";
import { isFrontWindow, ModalPortal } from "./ModalPortal";
import { FILE_NOT_OPENED, ownerErrorText } from "./owner-errors";
import { useStep } from "./page-steps";
import { Fold } from "./ui";
import { plainSentences } from "./what-changed";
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
import { arabic } from "../shared/arabic";

/** Beside the edge of the screen a finger means the way back of the phone. */
const SCREEN_EDGE = 32;
/** The lower end of a video has its own controls, and one of them moves sideways. */
const PLAYER_BAR = 96;
/** Less than this is a restless tap. */
const TURNS_FROM = 48;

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
  /** He decides about the result now. Later its warnings stand with the technical details. */
  deciding?: boolean;
  /** There is a result, so what is not here yet or did not come is worth a word. */
  isResult?: boolean;
  /** Another number asks for the result once more. */
  attempt?: number;
  onRetry?: () => void;
  /** What the drawer says under the picture, or in its place. */
  words?: (withMedia: boolean) => ReactNode;
  locale: "ar" | "en";
  /** What stands above "Technical details" in the drawer. */
  options?: ReactNode;
  /** What else stands under "Technical details" in the drawer. */
  children?: ReactNode;
};

const PREVIEWABLE_TEXT_EXT_RE =
  /\.(?:md|markdown|txt|json|jsonl|log|patch|diff|csv|yml|yaml|xml|html)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
/** Tells an owner nothing under a picture. */
const FILE_NAME_RE = /[\\/_]|\.\w{2,5}$/;
/** What he can open and use himself, and not only read. */
const PROGRAM_FILE_RE = /\.(?:apk|exe|msi)$/i;

/**
 * Where he can use the result himself: a page deep inside a site explains something, an address of this
 * computer opens on no phone, and the others are kept free for examples.
 */
function isFrontPage(href: string): boolean {
  const { hostname, pathname } = new URL(href);
  return (
    pathname.split("/").filter(Boolean).length < 2 &&
    !/^(?:localhost|127\.|\[::1\]|0\.0\.0\.0)|\.(?:localhost|local|test|invalid|example)$|(?:^|\.)example\.(?:com|net|org)$/i.test(hostname)
  );
}
const BEFORE_RE = /(?<![\p{L}\d])(?:before|قبل)(?![\p{L}\d])/iu;
const AFTER_RE = /(?<![\p{L}\d])(?:after|بعد)(?![\p{L}\d])/iu;

/** Two pictures of the same thing: their words or their files are named alike but for "before" and "after". */
function beforeAndAfter(images: readonly EvidenceAttachment[]): [EvidenceAttachment, EvidenceAttachment][] {
  const alike = (was: string, is: string) =>
    BEFORE_RE.test(was) && AFTER_RE.test(is) && was.replace(BEFORE_RE, "") === is.replace(AFTER_RE, "");
  return images.flatMap((before) => {
    const after = images.find((img) => alike(before.label, img.label) || alike(before.path ?? "", img.path ?? ""));
    return after ? [[before, after] as [EvidenceAttachment, EvidenceAttachment]] : [];
  });
}

/** Where evidence without a file leads: a public website, or a program running on this computer. */
function evidenceAddress(att: EvidenceAttachment) {
  return webAddress(att.url, { thisComputer: true });
}

/** Recordings often begin with an empty screen: until he plays one, it shows a moment from its middle. */
const STILL = {
  onLoadedMetadata: ({ currentTarget: video }: SyntheticEvent<HTMLVideoElement>) => {
    if (Number.isFinite(video.duration)) video.currentTime = video.duration / 2;
  },
  onPlay: ({ currentTarget: video }: SyntheticEvent<HTMLVideoElement>) => {
    if (video.played.length === 0 && Math.abs(video.currentTime - video.duration / 2) < 0.1) video.currentTime = 0;
  },
};

const PACKAGE_WAIT_MS = 15_000;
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
    summary: task.criticSummary || cutAtWord(evidence[0]?.summary ?? "", SHOWN.summary) || task.targetOutcome || "",
    criticVerdict: task.criticVerdict,
    criticSummary: task.criticSummary,
    highlights: highlights.slice(0, 8),
    caveats: caveats.slice(0, AGENT_LIMITS.caveats),
    attachments: attachments.slice(0, 24),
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
      text: ar ? arabic`عند المدير للمراجعة` : "With the manager for review",
      className: "cc-pill cc-stage-gm-review",
    };
  }
  if (verdict === "pass") {
    return { text: ar ? arabic`الفحص الآلي: نجح` : "Automatic check: passed", className: "cc-pill cc-stage-done" };
  }
  if (verdict === "revise") {
    return { text: ar ? arabic`الفحص الآلي: يحتاج تعديلاً` : "Automatic check: needs changes", className: "cc-pill cc-stage-review" };
  }
  if (verdict === "escalate_owner") {
    return { text: ar ? arabic`الفحص الآلي: يحتاج قرارك` : "Automatic check: needs you", className: "cc-pill cc-stage-review" };
  }
  return null;
}

/**
 * What a piece of work has to show. The details of a task (`mode="drawer"`) lead with the result: what
 * changed, how it looks, how to try it and what is still open. The rest stands under one line there.
 * Focus cards (`mode="card"`) list everything:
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
  deciding = true,
  isResult = false,
  attempt = 0,
  onRetry,
  words,
  locale,
  options,
  children,
}: ApprovalEvidenceViewProps) {
  const rpc = useRpc<typeof rpcContract>();
  const showInCloudroom = useFilePreview(task.projectId);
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

  const shortList = useRef(seed);
  shortList.current = seed;

  const [loaded, setPkg] = useState<ApprovalPackage>(
    () => packageCache.get(cacheKey) ?? seed,
  );
  // Agents choose the ids of their files themselves and use one twice; only the address tells files apart.
  const pkg = useMemo(
    () => ({
      ...loaded,
      attachments: loaded.attachments.map((a) => ({ ...a, id: a.path ?? a.url ?? a.id })),
    }),
    [loaded],
  );
  const [loading, setLoading] = useState(false);
  /** The whole package did not come: what stands here is the short list of the board. */
  const [failed, setFailed] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  /** The open picture, by id: more evidence neither closes it nor puts another one in its place. */
  const [openMediaId, setOpenMediaId] = useState<string | null>(null);
  const [textModal, setTextModal] = useState<{
    title: string;
    path: string;
    content: string;
    truncated: boolean;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [failedMedia, setFailedMedia] = useState<Record<string, MediaFailure>>({});
  const [retryCountById, setRetryCountById] = useState<Record<string, number>>({});
  /** By address. */
  const [askedOutside, setAskedOutside] = useState<Record<string, true>>({});
  const [lightboxZoomed, setLightboxZoomed] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [compareSplitPct, setCompareSplitPct] = useState(50);
  const [allCaveats, setAllCaveats] = useState(false);
  const [allMedia, setAllMedia] = useState(false);
  /** How far down the result he was when he opened all pictures. With them folded he stands there again. */
  const beforeAll = useRef<number | null>(null);
  const [technical, setTechnical] = useState(false);
  const [changes, setChanges] = useState<{ files: number; additions: number; deletions: number } | null>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const headTokenByIdRef = useRef<Record<string, number>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const arrived = (whole: ApprovalPackage) => {
      setPkg(whole);
      // The button he may have pressed for it goes away: the keyboard stays with the result.
      if (retry.current?.contains(document.activeElement)) root.current?.focus({ preventScroll: true });
      setFailed(false);
    };
    const cached = packageCache.get(cacheKey);
    if (cached) {
      arrived(cached);
      return;
    }
    // News about the same task: what he looks at stays until the whole package is here.
    setPkg((shown) => (shown.taskId === task.id ? shown : shortList.current));
    let cancelled = false;
    setLoading(true);
    // An answer that is still on its way after that counts when it comes, and he can ask again meanwhile.
    const late = setTimeout(() => setFailed(true), PACKAGE_WAIT_MS);
    void rpc
      .call("getTaskApprovalPackage", { taskId: task.id })
      .then((res) => {
        storeApprovalPackage(task.id, cacheKey, res.package);
        if (!cancelled) arrived(res.package);
      })
      .catch(() => {
        if (cancelled) return;
        setPkg(shortList.current);
        setFailed(true);
      })
      .finally(() => {
        clearTimeout(late);
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(late);
    };
  }, [cacheKey, rpc, task.id, attempt]);

  // Cloudroom takes seconds to count the changed files, so it is asked only when he opens the technical part.
  useEffect(() => {
    if (!technical) return;
    let cancelled = false;
    void rpc
      .call("getTaskDiffFiles", { taskId: task.id })
      .then(({ outcome, files: changed }) => {
        if (cancelled || outcome !== "available") return;
        const sum = (of: "additions" | "deletions") => changed.reduce((total, file) => total + file[of], 0);
        setChanges({ files: changed.length, additions: sum("additions"), deletions: sum("deletions") });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      setChanges(null);
    };
  }, [technical, cacheKey, rpc, task.id]);

  const closeLightbox = () => {
    setOpenMediaId(null);
    setLightboxZoomed(false);
    setCompareMode(false);
  };

  useEffect(() => {
    setFailedMedia({});
    setRetryCountById({});
    setAskedOutside({});
    closeLightbox();
    setTextModal(null);
    setAllCaveats(false);
    beforeAll.current = null;
    setAllMedia(false);
  }, [task.id]);

  const scroller = () => root.current?.closest(".cc-inspector-scroll");
  useStep(allMedia, () => setAllMedia(false));
  useLayoutEffect(() => {
    const page = scroller();
    if (allMedia || !page || beforeAll.current === null) return;
    page.scrollTop = beforeAll.current;
    beforeAll.current = null;
  }, [allMedia]);

  const images = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "image" && (a.path || evidenceAddress(a))),
    [pkg.attachments],
  );
  const videos = useMemo(
    () => pkg.attachments.filter((a) => a.kind === "video" && (a.path || evidenceAddress(a))),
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
    () =>
      pkg.attachments.flatMap((a) => {
        const page = a.kind === "link" ? evidenceAddress(a) : null;
        return page ? [{ id: a.id, label: a.label, ...page }] : [];
      }),
    [pkg.attachments],
  );
  const visualMedia = useMemo(() => [...images, ...videos], [images, videos]);
  const openIndex = visualMedia.findIndex((media) => media.id === openMediaId);
  const mediaLightboxIdx = openIndex < 0 ? null : openIndex;

  // A picture that is no longer part of the evidence must not open again by itself later.
  useEffect(() => {
    if (openMediaId !== null && openIndex < 0) closeLightbox();
  }, [openMediaId, openIndex]);

  const showMedia = (idx: number) => {
    // What plays in the page does not go on behind the large view.
    root.current?.querySelectorAll("video").forEach((video) => video.pause());
    setLightboxZoomed(false);
    setCompareMode(false);
    setOpenMediaId(visualMedia[(idx + visualMedia.length) % visualMedia.length]?.id ?? null);
  };

  /** Where the one finger lies that may turn the picture. */
  const finger = useRef<{ x: number; y: number } | null>(null);
  const touchPicture = ({ touches, target }: TouchEvent) => {
    const { clientX: x, clientY: y } = touches[0]!;
    const isEnlarged = lightboxZoomed || (window.visualViewport?.scale ?? 1) > 1.01;
    const isOnBar = target instanceof HTMLVideoElement && y > target.getBoundingClientRect().bottom - PLAYER_BAR;
    const isAtEdge = Math.min(x, window.innerWidth - x) < SCREEN_EDGE;
    finger.current = touches.length > 1 || isEnlarged || isOnBar || isAtEdge ? null : { x, y };
  };
  const leavePicture = ({ changedTouches }: TouchEvent) => {
    const from = finger.current;
    finger.current = null;
    if (!from || mediaLightboxIdx === null || visualMedia.length < 2) return;
    const x = changedTouches[0]!.clientX - from.x;
    const y = changedTouches[0]!.clientY - from.y;
    // The next picture comes from the side where the words go on.
    if (Math.abs(x) >= Math.max(TURNS_FROM, 2 * Math.abs(y))) showMedia(mediaLightboxIdx + ((x > 0) === ar ? 1 : -1));
  };

  const pairs = useMemo(() => beforeAndAfter(images), [images]);
  const pairOf = (att: EvidenceAttachment | undefined) => pairs.find((pair) => att && pair.includes(att));

  const openCompareMode = () => {
    setCompareSplitPct(50);
    setLightboxZoomed(false);
    setCompareMode(true);
  };

  useEffect(() => {
    if (mediaLightboxIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (!isFrontWindow(lightboxRef.current)) return;
      // A player uses these keys itself.
      if (e.target instanceof Element && e.target.matches("video")) return;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const step = (e.key === "ArrowLeft") === ar ? 1 : -1;
        if (compareMode) {
          e.preventDefault();
          setCompareSplitPct((p) => Math.max(0, Math.min(100, p + 5 * step)));
        } else if (visualMedia.length > 1) {
          e.preventDefault();
          showMedia(mediaLightboxIdx + step);
        }
      } else if (
        (e.key === "z" || e.key === "Z") &&
        !compareMode &&
        visualMedia[mediaLightboxIdx]?.kind === "image"
      ) {
        setLightboxZoomed((z) => !z);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ar, compareMode, mediaLightboxIdx, visualMedia]);

  const visibleHighlights = pkg.highlights.slice(0, mode === "card" ? 3 : 6);
  const visibleCaveats = pkg.caveats.slice(0, 2);
  const hasAnyAttachment = pkg.attachments.length > 0;
  const cMeta = criticLabel(pkg.criticVerdict, ar, reviewLane, isHold);
  const humanizedSummary = humanizeTechnicalText(pkg.summary, ar).plain;

  const handleOpenOrReveal = async (filePath: string, reveal = false) => {
    try {
      const res = await rpc.call("openEvidenceAsset", { path: filePath, reveal });
      if (!res.ok) {
        toast.error(ownerErrorText(res.error, FILE_NOT_OPENED, ar));
        return;
      }
      toast.success(
        res.action === "reveal"
          ? ar
            ? arabic`تم فتح موقع الملف في المجلد`
            : "Revealed file in folder"
          : ar
            ? arabic`تم فتح الملف`
            : "File opened",
      );
    } catch (err) {
      toast.error(ownerErrorText(err, FILE_NOT_OPENED, ar));
    }
  };

  const handlePreviewText = async (att: EvidenceAttachment) => {
    if (!att.path || openingId) return;
    setOpeningId(att.id);
    const shown = await showInCloudroom(att.path);
    setOpeningId(null);
    if (shown) return;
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
                error: ownerErrorText(data.error, FILE_NOT_OPENED, ar),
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
              error: ar ? arabic`تعذّر الوصول إلى الملف الآن.` : "The file could not be reached just now.",
            }
          : null,
      );
    }
  };

  /** Empty while the owner has not asked for a picture or video from another website. */
  const mediaSrc = (att: EvidenceAttachment) => {
    if (!att.path) {
      return askedOutside[att.url ?? ""] ? evidenceAddress(att)?.href ?? "" : "";
    }
    const base = buildEvidenceMediaUrl(att.path);
    const retry = retryCountById[att.id] ?? 0;
    return retry > 0 ? `${base}&r=${retry}` : base;
  };

  const handleMediaError = (att: EvidenceAttachment, src: string) => {
    setFailedMedia((prev) => ({ ...prev, [att.id]: prev[att.id] ?? "unknown" }));
    if (!src || !att.path) return;
    const token = (headTokenByIdRef.current[att.id] ?? 0) + 1;
    headTokenByIdRef.current[att.id] = token;
    void mediaFailure(src).then((reason) => {
      if (!mountedRef.current || headTokenByIdRef.current[att.id] !== token) return;
      setFailedMedia((prev) => (prev[att.id] ? { ...prev, [att.id]: reason } : prev));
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
    const mediaKind = att.kind === "video" ? "video" : "image";
    const outside = att.path || askedOutside[att.url ?? ""] ? null : evidenceAddress(att);
    if (outside) {
      return (
        <OutsideMedia
          key={att.id}
          kind={mediaKind}
          host={outside.host}
          className={className}
          locale={locale}
          onLoad={() => setAskedOutside((prev) => ({ ...prev, [att.url ?? ""]: true }))}
        />
      );
    }
    return (
      <MediaFallback
        key={att.id}
        kind={mediaKind}
        reason={failedMedia[att.id] ?? "unknown"}
        className={className}
        locale={locale}
        onRetry={() => handleRetryMedia(att.id)}
      />
    );
  };

  const list = (texts: readonly string[]) => (
    <ul className="cc-ev-list">
      {texts.map((text) => {
        const plain = humanizeTechnicalText(text, ar).plain;
        return (
          <li key={text} dir={resolveTextDir(plain, locale)}>
            {plain}
          </li>
        );
      })}
    </ul>
  );

  const verdict = cMeta ? <span className={cMeta.className}>{cMeta.text}</span> : null;

  const highlights =
    visibleHighlights.length > 0 ? (
      <div className="cc-ev-block">
        <span className="cc-form-label">{ar ? arabic`ما تحقّق منه الفريق` : "What the team has checked"}</span>
        {list(visibleHighlights)}
      </div>
    ) : null;

  const nameOf = (att: EvidenceAttachment): string | null => {
    if (mode === "card") return att.label;
    if (!allMedia && pairOf(att)) return pairOf(att)![0] === att ? (ar ? arabic`قبل` : "Before") : ar ? arabic`بعد` : "After";
    return FILE_NAME_RE.test(att.label) || plainSentences(att.label, ar).length === 0 ? null : att.label;
  };

  const gallery = (media: readonly EvidenceAttachment[]) => (
    <div className={`cc-ev-media-grid cc-ev-media-grid-${mode}`}>
      {media.map((att) => {
        const src = mediaSrc(att);
        const isBroken = Boolean(failedMedia[att.id]);
        const name = nameOf(att);
        const open = () => showMedia(visualMedia.indexOf(att));
        if (att.kind === "video") {
          return (
            <figure key={att.id} className="cc-ev-media-card cc-ev-video-card">
              {!isBroken && src ? (
                <video
                  controls
                  preload="metadata"
                  src={src}
                  aria-label={att.label}
                  className="cc-ev-video"
                  {...STILL}
                  onError={() => handleMediaError(att, src)}
                />
              ) : (
                renderFallback(att, "cc-ev-media-fallback")
              )}
              {mode === "card" || name ? (
                <figcaption className="cc-ev-media-caption">
                  <span className="cc-ev-media-label" dir={resolveTextDir(name ?? "", locale)}>{name}</span>
                  {mode === "card" ? (
                    <button type="button" className="cc-btn cc-btn-sm cc-ev-mini-btn" onClick={open}>
                      {ar ? arabic`تكبير` : "Expand"}
                    </button>
                  ) : null}
                </figcaption>
              ) : null}
            </figure>
          );
        }
        return (
          <figure key={att.id} className="cc-ev-media-card">
            {!isBroken && src ? (
              <button
                type="button"
                className="cc-ev-thumb-btn"
                aria-label={ar ? arabic`تكبير صورة ${att.label}` : `Open ${att.label}`}
                onClick={open}
              >
                <img
                  src={src}
                  alt={att.label}
                  className="cc-ev-thumb"
                  loading="lazy"
                  onError={() => handleMediaError(att, src)}
                />
                <span className="cc-ev-thumb-zoom-hint" aria-hidden="true">
                  {ar ? arabic`تكبير` : "Expand"}
                </span>
              </button>
            ) : (
              renderFallback(att, "cc-ev-media-fallback")
            )}
            {name ? (
              <figcaption className="cc-ev-media-caption">
                <span className="cc-ev-media-label" dir={resolveTextDir(name, locale)}>{name}</span>
                {/* The large view of the picture has it as well. */}
                {mode === "card" && att.path ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-ev-mini-btn"
                    onClick={() => void handleOpenOrReveal(att.path!, true)}
                  >
                    {ar ? arabic`المجلد` : "Folder"}
                  </button>
                ) : null}
              </figcaption>
            ) : null}
          </figure>
        );
      })}
    </div>
  );

  const fileList = (shownLinks: typeof links) => (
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
                  aria-busy={openingId === att.id}
                  onClick={() => void handlePreviewText(att)}
                >
                  {openingId === att.id
                    ? ar ? arabic`جاري الفتح...` : "Opening..."
                    : ar ? arabic`معاينة` : "Preview"}
                </button>
              ) : null}
              {att.path ? (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-ev-mini-btn"
                  onClick={() => void handleOpenOrReveal(att.path!, true)}
                >
                  {ar ? arabic`أرِني الملف` : "Show the file"}
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
      {shownLinks.map((att) => (
        <div key={att.id} className="cc-asset-chip">
          <span className="cc-asset-kind cc-asset-kind-link" dir="ltr">URL</span>
          <div className="cc-asset-meta">
            <UrlLink href={att.href} className="cc-site-link">
              {att.label}
            </UrlLink>
            <bdi dir="ltr" className="cc-asset-size cc-wrap-url">
              {att.host}
            </bdi>
          </div>
        </div>
      ))}
    </div>
  );

  const changesLine = changes ? (
    <p className="cc-item-notes">
      {ar ? arabic`عدد الملفات التي تغيّرت` : "Number of changed files"}: {changes.files}{" "}
      <bdi dir="ltr">
        (+{changes.additions} / -{changes.deletions})
      </bdi>
    </p>
  ) : null;

  const loadingChip = loading ? (
    <span className="cc-meta-chip">
      {ar ? arabic`يجلب المرفقات...` : "Loading evidence..."}
    </span>
  ) : null;

  const asCard = () => {
    const techCount = reports.length + files.length + links.length;
    return (
      <>
        {pkg.summary && visibleHighlights.length === 0 && visibleCaveats.length === 0 ? (
          <div className="cc-ev-summary-block">
            <div className="cc-row-between">
              <span className="cc-label">{ar ? arabic`ملخّص الدليل` : "Evidence summary"}</span>
              {verdict}
            </div>
            <p className="cc-hero-goal-text" dir={resolveTextDir(humanizedSummary, locale)}>
              {humanizedSummary}
            </p>
          </div>
        ) : null}
        {visibleCaveats.length > 0 ? (
          <div className="cc-caveat-banner" role="note">
            <span className="cc-caveat-title">
              {ar ? arabic`تنبيهات وتحفّظات قبل الاعتماد` : "Caveats & warnings"}
            </span>
            {list(visibleCaveats)}
          </div>
        ) : null}
        {highlights}
        {visualMedia.length > 0 ? (
          <div className="cc-ev-block">
            <span className="cc-label">
              {ar ? (
                <>
                  {arabic`الأدلة البصرية (`}
                  {images.length > 0 ? (
                    <>
                      {arabic`صور: `}<span className="cc-ltr-num">{images.length}</span>
                    </>
                  ) : null}
                  {images.length > 0 && videos.length > 0 ? arabic`، ` : null}
                  {videos.length > 0 ? (
                    <>
                      {arabic`فيديو: `}<span className="cc-ltr-num">{videos.length}</span>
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
            {gallery(visualMedia)}
          </div>
        ) : null}
        {techCount > 0 ? (
          <details className="cc-tech-evidence-details">
            <summary className="cc-label cc-tech-evidence-summary">
              {ar ? (
                <>
                  {arabic`تفاصيل وملفات تقنية للمطورين (`}<span className="cc-ltr-num">{techCount}</span>)
                </>
              ) : (
                <>
                  Developer technical evidence (<span className="cc-ltr-num">{techCount}</span>)
                </>
              )}
            </summary>
            <div className="cc-tech-evidence-body">{fileList(links)}</div>
          </details>
        ) : null}
        <div className="cc-ev-meta-strip">
          {pkg.subtaskCounts.total > 0 ? (
            <span className="cc-meta-chip">
              {ar ? arabic`فرعية: ` : "Subtasks: "}
              <span className="cc-ltr-num">
                {pkg.subtaskCounts.done}/{pkg.subtaskCounts.total}
              </span>
            </span>
          ) : null}
          {loadingChip ??
            (hasAnyAttachment ? null : (
              <span className="cc-ev-soft-note">
                {ar
                  ? arabic`لا توجد صور أو ملفات مرفقة بعد — يمكنك الاعتماد أو طلب إرفاق دليل`
                  : "No visual/file attachments yet — you may approve or request evidence"}
              </span>
            ))}
        </div>
      </>
    );
  };

  const asDetails = () => {
    // One look is enough to know what it is: the newest picture that is still there, as in the list that he
    // came from, or the video. What stands on another website shows nothing before he asks for it.
    const here = visualMedia.filter((att) => att.path);
    const looks = here.length > 0 ? here : visualMedia;
    const look = looks.find((att) => !failedMedia[att.id]) ?? looks[0];
    const pair = pairOf(look);
    const first = pair ?? looks.filter((att) => att === look);
    const video = look?.kind === "video" ? look : null;
    const compared = pair ?? pairs[0];
    const all = visualMedia.length;
    const site = links.find((link) => isFrontPage(link.href));
    const program = files.find((file) => PROGRAM_FILE_RE.test(file.path ?? ""));
    const plainCaveats = deciding ? pkg.caveats.map((text) => plainSentences(text, ar).join(" ")).filter(Boolean) : [];
    const otherLinks = links.filter((link) => link !== site);
    const tryLabel = (title: string, note: string) => (
      <span className="cc-answer-text">
        <span className="cc-answer-title">{title}</span>
        <bdi dir="ltr" className="cc-answer-note">{note}</bdi>
      </span>
    );
    return (
      <>
        {!isResult ? null : failed ? (
          <div ref={retry} className="cc-ev-block" role="alert">
            <p className="cc-owner-card-note">
              {ar ? arabic`لم تصل النتيجة كاملة، فقد ينقص هنا شيء منها.` : "The result has not come completely, so something of it may be missing here."}
            </p>
            <button type="button" className="cc-answer-btn" aria-busy={loading} onClick={onRetry}>
              {loading ? (ar ? arabic`تصل الآن…` : "It is coming…") : ar ? arabic`اجلبها مرة أخرى` : "Get it once more"}
            </button>
          </div>
        ) : loading && !hasAnyAttachment ? (
          <p className="cc-owner-card-note cc-ev-coming" role="status">
            {ar ? arabic`تصل صور النتيجة وملفاتها الآن…` : "The pictures and files of the result are coming…"}
          </p>
        ) : null}
        {all > 0 ? (
          <div className="cc-ev-block">
            {gallery(allMedia ? visualMedia : first)}
            {compared || video || first.length < all ? (
              <div className="cc-ev-ways">
                {compared ? (
                  <button
                    type="button"
                    className="cc-quiet-btn"
                    onClick={() => {
                      showMedia(visualMedia.indexOf(compared[0]));
                      openCompareMode();
                    }}
                  >
                    {ar ? arabic`قارن قبل وبعد` : "Compare before and after"}
                  </button>
                ) : null}
                {video ? (
                  <button type="button" className="cc-quiet-btn" onClick={() => showMedia(visualMedia.indexOf(video))}>
                    {ar ? arabic`افتحه كبيراً` : "Open it large"}
                  </button>
                ) : null}
                {first.length < all ? (
                  <button
                    type="button"
                    className="cc-quiet-btn"
                    aria-expanded={allMedia}
                    onClick={() => {
                      if (!allMedia) beforeAll.current = scroller()?.scrollTop ?? null;
                      setAllMedia(!allMedia);
                    }}
                  >
                    {allMedia
                      ? ar ? arabic`أقل` : "Less"
                      : videos.length === 0
                        ? ar ? arabic`كل الصور (${all})` : `All pictures (${all})`
                        : images.length === 0
                          ? ar ? arabic`كل المقاطع (${all})` : `All videos (${all})`
                          : ar ? arabic`كل الصور والمقاطع (${all})` : `All pictures and videos (${all})`}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {words?.(all > 0)}
        {site ? (
          <UrlLink href={site.href} className="cc-answer-btn cc-link-btn">
            {tryLabel(ar ? arabic`جرّبه بنفسك` : "Try it yourself", site.host)}
          </UrlLink>
        ) : program ? (
          <button type="button" className="cc-answer-btn" onClick={() => void handleOpenOrReveal(program.path!, true)}>
            {tryLabel(ar ? arabic`أرِني ملف التجربة على الكمبيوتر` : "Show me the file to try on the computer", program.label)}
          </button>
        ) : null}
        {plainCaveats.length > 0 ? (
          <div className="cc-ev-block" role="note">
            <span className="cc-form-label">{ar ? arabic`ملاحظات الفريق` : "Notes from the team"}</span>
            {list(allCaveats ? plainCaveats : plainCaveats.slice(0, 1))}
            {plainCaveats.length > 1 ? (
              <div className="cc-ev-ways">
                <button
                  type="button"
                  className="cc-quiet-btn"
                  aria-expanded={allCaveats}
                  onClick={() => setAllCaveats((was) => !was)}
                >
                  {allCaveats ? (ar ? arabic`أقل` : "Less") : ar ? arabic`اقرأ الباقي` : "Read the rest"}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        {options}
        <Fold label={ar ? arabic`التفاصيل التقنية` : "Technical details"} open={technical} onToggle={() => setTechnical((was) => !was)}>
          {children}
          {highlights}
          {pkg.caveats.some((text) => !plainCaveats.includes(text)) ? (
            <div className="cc-ev-block">
              <span className="cc-form-label">{ar ? arabic`ما نبّه إليه الفريق` : "What the team warns about"}</span>
              {list(pkg.caveats)}
            </div>
          ) : null}
          {files.length + reports.length + otherLinks.length > 0 ? (
            <div className="cc-ev-block">
              <span className="cc-form-label">{ar ? arabic`الملفات والتقارير المرفقة` : "Attached files and reports"}</span>
              {fileList(otherLinks)}
            </div>
          ) : null}
          {cMeta ? <p className="cc-item-notes">{cMeta.text}</p> : null}
          {changesLine}
          {loading ? (
            <p className="cc-item-notes" role="status">
              {ar ? arabic`تصل المرفقات الآن…` : "The attachments are coming…"}
            </p>
          ) : null}
        </Fold>
      </>
    );
  };

  return (
    <div ref={root} tabIndex={-1} className={`cc-ev-pkg cc-ev-pkg-${mode}`}>
      {mode === "card" ? asCard() : asDetails()}

      {/* Fullscreen Media Lightbox (Images + Videos) via Portal */}
      {(() => {
        const active = mediaLightboxIdx === null ? undefined : visualMedia[mediaLightboxIdx];
        if (mediaLightboxIdx === null || !active) return null;
        const src = mediaSrc(active);
        const activeFailed = Boolean(failedMedia[active.id]);
        const pair = pairOf(active);
        const node = (
          <div className="cc-lightbox-backdrop" dir={ar ? "rtl" : "ltr"}>
            <div
              ref={lightboxRef}
              className="cc-lightbox-dialog cc-lightbox-dialog-wide"
              role="dialog"
            >
              <div className="cc-lightbox-head">
                <div className="cc-chip-row" aria-live="polite" aria-atomic="true">
                  <h3 className="cc-card-title" dir={resolveTextDir(active.label, locale)}>{active.label}</h3>
                  {visualMedia.length > 1 ? (
                    <span className="cc-meta-chip cc-ltr-num">
                      {mediaLightboxIdx + 1}/{visualMedia.length}
                    </span>
                  ) : null}
                </div>
                <button type="button" className="cc-btn cc-btn-sm cc-lightbox-close" onClick={closeLightbox}>
                  {ar ? arabic`إغلاق` : "Close"}
                </button>
              </div>

              {compareMode && pair ? (() => {
                const [beforeImg, afterImg] = pair;
                const beforeSrc = mediaSrc(beforeImg);
                const afterSrc = mediaSrc(afterImg);
                const waiting = pair.filter((im) => !mediaSrc(im));
                const clipValue = ar
                  ? `inset(0 0 0 ${100 - compareSplitPct}%)`
                  : `inset(0 ${100 - compareSplitPct}% 0 0)`;
                const dividerPosStyle = ar
                  ? { insetInlineStart: `${compareSplitPct}%` }
                  : { left: `${compareSplitPct}%` };
                return (
                  <div className="cc-diff-wrap">
                    {waiting.length > 0 ? (
                      waiting.map((im) => renderFallback(im, "cc-lightbox-fallback"))
                    ) : (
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
                        {ar ? arabic`قبل` : "Before"}
                      </span>
                      <span className="cc-diff-badge cc-diff-badge-after">
                        {ar ? arabic`بعد` : "After"}
                      </span>
                      <div className="cc-diff-divider" style={dividerPosStyle} aria-hidden="true">
                        <span className="cc-diff-handle">⇄</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={compareSplitPct}
                        aria-label={ar ? arabic`مؤشر مقارنة قبل وبعد` : "Before and after comparison slider"}
                        className="cc-diff-range"
                        onChange={(e) => setCompareSplitPct(Number(e.target.value))}
                      />
                    </div>
                    )}
                  </div>
                );
              })() : (
              <div
                className={
                  lightboxZoomed && active.kind === "image"
                    ? "cc-lightbox-stage cc-lightbox-stage-zoomed"
                    : "cc-lightbox-stage"
                }
                onTouchStart={touchPicture}
                onTouchEnd={leavePicture}
                onTouchCancel={() => (finger.current = null)}
              >
                {activeFailed || !src ? (
                  renderFallback(active, "cc-lightbox-fallback")
                ) : active.kind === "video" ? (
                  <video
                    controls
                    src={src}
                    className="cc-lightbox-video"
                    {...STILL}
                    onError={() => handleMediaError(active, src)}
                  />
                ) : (
                  <button
                    type="button"
                    className="cc-lightbox-zoom"
                    aria-label={ar ? arabic`بحجمها الكامل` : "Full size"}
                    aria-pressed={lightboxZoomed}
                    onClick={() => setLightboxZoomed((z) => !z)}
                  >
                    <img
                      src={src}
                      alt={active.label}
                      className={
                        lightboxZoomed
                          ? "cc-lightbox-img cc-lightbox-img-zoomed"
                          : "cc-lightbox-img"
                      }
                      onError={() => handleMediaError(active, src)}
                    />
                  </button>
                )}
              </div>
              )}

              {visualMedia.length > 1 ? (
                <div
                  className="cc-lightbox-filmstrip"
                  role="group"
                  aria-label={ar ? arabic`كل الصور والمقاطع` : "All pictures and videos"}
                >
                  {visualMedia.map((item, i) => {
                    const thumbSrc = mediaSrc(item);
                    const isActive = i === mediaLightboxIdx;
                    const itemBroken = Boolean(failedMedia[item.id]);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={isActive ? "true" : undefined}
                        aria-label={item.label}
                        title={item.label}
                        className={
                          isActive
                            ? "cc-lightbox-filmstrip-btn cc-lightbox-filmstrip-active"
                            : "cc-lightbox-filmstrip-btn"
                        }
                        onClick={() => showMedia(i)}
                      >
                        {item.kind === "video" ? (
                          <span className="cc-lightbox-filmstrip-badge">{ar ? arabic`فيديو` : "Video"}</span>
                        ) : itemBroken || !thumbSrc ? (
                          <span className="cc-lightbox-filmstrip-badge">{itemBroken ? "!" : ar ? arabic`رابط` : "Link"}</span>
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

              {visualMedia.length > 1 ? (
                <div className="cc-answers cc-answers-even">
                  <button type="button" className="cc-answer-btn" onClick={() => showMedia(mediaLightboxIdx - 1)}>
                    {ar ? arabic`السابق` : "Previous"}
                  </button>
                  <button type="button" className="cc-answer-btn" onClick={() => showMedia(mediaLightboxIdx + 1)}>
                    {ar ? arabic`التالي` : "Next"}
                  </button>
                </div>
              ) : null}
              {pair ? (
                <button
                  type="button"
                  className="cc-quiet-btn"
                  onClick={() => (compareMode ? setCompareMode(false) : openCompareMode())}
                >
                  {compareMode ? (ar ? arabic`الصورة وحدها` : "The picture alone") : ar ? arabic`قارن قبل وبعد` : "Compare before and after"}
                </button>
              ) : null}
              {active.path ? (
                <button
                  type="button"
                  className="cc-quiet-btn cc-lightbox-file"
                  onClick={() => void handleOpenOrReveal(active.path!, true)}
                >
                  {ar ? arabic`أرِني الملف على الكمبيوتر` : "Show me the file on the computer"}
                </button>
              ) : null}
            </div>
          </div>
        );
        return <ModalPortal open onClose={closeLightbox}>{node}</ModalPortal>;
      })()}

      {/* Text Report Preview Modal via Portal */}
      {(() => {
        if (!textModal) return null;
        const node = (
          <div className="cc-lightbox-backdrop" dir={ar ? "rtl" : "ltr"}>
            <div className="cc-lightbox-dialog cc-text-preview-dialog" role="dialog">
              <div className="cc-lightbox-head">
                <h3 className="cc-card-title" dir={resolveTextDir(textModal.title, locale)}>{textModal.title}</h3>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-lightbox-close"
                  onClick={() => setTextModal(null)}
                >
                  {ar ? arabic`إغلاق` : "Close"}
                </button>
              </div>
              <p className="cc-item-notes cc-path-chip" dir="ltr">{textModal.path}</p>
              {textModal.loading ? (
                <p className="cc-item-notes" role="status">{ar ? arabic`يصل التقرير الآن…` : "The report is coming…"}</p>
              ) : textModal.error ? (
                <p className="cc-ask-text cc-ask-error" role="alert">{textModal.error}</p>
              ) : MARKDOWN_EXT_RE.test(textModal.path) ? (
                <div className="cc-file-preview-body">
                  <ReportMarkdown text={textModal.content} locale={locale} />
                </div>
              ) : (
                <pre className="cc-text-preview-pre" dir="auto">{textModal.content}</pre>
              )}
              {textModal.truncated ? (
                <p className="cc-item-notes">
                  {ar ? arabic`هذا أول الملف فقط، فهو طويل.` : "This is only the first part of a long file."}
                </p>
              ) : null}
              <div className="cc-other-ways">
                <button
                  type="button"
                  className="cc-other-btn"
                  onClick={() => void handleOpenOrReveal(textModal.path, true)}
                >
                  {ar ? arabic`أرِني الملف على الكمبيوتر` : "Show me the file on the computer"}
                </button>
                <button
                  type="button"
                  className="cc-other-btn"
                  onClick={() => void handleOpenOrReveal(textModal.path, false)}
                >
                  {ar ? arabic`افتحه على الكمبيوتر` : "Open it on the computer"}
                </button>
              </div>
            </div>
          </div>
        );
        return <ModalPortal open onClose={() => setTextModal(null)}>{node}</ModalPortal>;
      })()}
    </div>
  );
}
