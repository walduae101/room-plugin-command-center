import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Markdown,
  ThreadChat,
  useRoomNavigate,
  useRpc,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { detectFirstWordDir } from "../shared/ui-model";
import { tabStops } from "./focus";
import { openFilePreview } from "./local-files";
import { menuKeys } from "./menu-keys";
import { ModalPortal } from "./ModalPortal";
import { FILE_NOT_OPENED, LINK_NOT_OPENED, ownerErrorText } from "./owner-errors";
import { arabic } from "../shared/arabic";

type PreviewState = {
  kind: "markdown" | "text" | "image";
  resolvedPath: string;
  name: string;
  ext: string;
  line: number | null;
  text?: string;
  truncated?: boolean;
  mediaUrl?: string;
};

type ResolvedChatLink = {
  ok: boolean;
  kind: "markdown" | "text" | "image" | "external" | "url";
  resolvedPath: string;
  resolvedUrl?: string;
  isDirectory?: boolean;
  revealOnly?: boolean;
  previewHostId?: string;
  name: string;
  ext: string;
  line: number | null;
  text?: string;
  truncated?: boolean;
  mediaUrl?: string;
  error?: string;
};

type LinkContextMenuState = {
  x: number;
  y: number;
  rawHref: string;
  linkText: string;
  messageContext: string;
  occurrenceIndex: number;
  loading: boolean;
  resolved: ResolvedChatLink | null;
  isThreadRouteId: string | null;
};

type InteractiveLinkBoundaryProps = {
  projectId?: string | null;
  threadId?: string | null;
  locale: "ar" | "en";
  className?: string;
  hideNativeFollowUps?: boolean;
  children: ReactNode;
};

const PACKAGE_OR_SCRIPT_EXTS = new Set([
  "apk",
  "aab",
  "cmd",
  "bat",
  "exe",
  "msi",
  "ps1",
  "sh",
  "zip",
  "7z",
  "rar",
  "dmg",
  "pkg",
  "appimage",
  "deb",
  "rpm",
  "html",
  "htm",
  "svg",
]);

const PROTECTED_CHAT_SURFACE_SELECTOR =
  "textarea, input:not([type='hidden']), [contenteditable], .ProseMirror, [data-markdown-preview], [data-app-composer], [data-promptbox], [data-promptbox-shell], [data-follow-up-composer-anchor], [data-follow-up-composer-footer], [data-promptbox-input-region], [data-promptbox-editor-content], [data-prompt-shaper-actions], [data-plugin-composer-action], [data-plugin-composer-action-plugin], [role='dialog'], [role='alertdialog'], form";

const PROTECTED_ANCESTOR_SELECTOR =
  "[data-markdown-preview], [data-follow-up-composer-anchor], [data-promptbox-input-region], [data-follow-up-composer-footer], [role='dialog'], [role='alertdialog'], form";

const FOLLOWUPS_ARIA_RE = /^(?:suggested\s+)?follow-?ups?$/i;

function isProtectedFromSuppression(el: HTMLElement, root: HTMLElement): boolean {
  if (el === root) return true;
  if (el.matches(PROTECTED_CHAT_SURFACE_SELECTOR)) return true;
  if (el.closest(PROTECTED_ANCESTOR_SELECTOR) !== null) return true;
  if (el.querySelector(PROTECTED_CHAT_SURFACE_SELECTOR) !== null) return true;
  return false;
}

function isSharedComposerStack(el: HTMLElement): boolean {
  if (el.parentElement?.matches("[data-app-composer], [data-promptbox-shell]") !== true) {
    return false;
  }
  const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
  return !FOLLOWUPS_ARIA_RE.test(ariaLabel);
}

function matchesNativeFollowUpsCard(el: HTMLElement, root: HTMLElement): boolean {
  if (isProtectedFromSuppression(el, root) || isSharedComposerStack(el)) return false;

  const text = (el.textContent ?? "").trim();
  if (text.length > 2600) return false;

  const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
  if (FOLLOWUPS_ARIA_RE.test(ariaLabel)) {
    if (el.parentElement && el.parentElement !== root) {
      const rect = el.getBoundingClientRect();
      if (rect.height > 620) return false;
    }
    return true;
  }

  if (!text || !/follow-?ups/i.test(text)) return false;

  const hasHeaderLabel = Array.from(
    el.querySelectorAll<HTMLElement>("span, div, h3, h4, p, button"),
  ).some(
    (child) =>
      child.children.length === 0 &&
      /^follow-?ups$/i.test((child.textContent ?? "").trim()),
  );
  if (!hasHeaderLabel) return false;

  const hasActionButton = Array.from(el.querySelectorAll("button")).some(
    (btn) =>
      /\bsend\b/i.test((btn.textContent ?? "").trim()) ||
      /follow-?up/i.test((btn.getAttribute("aria-label") ?? "").trim()),
  );
  if (!hasActionButton) return false;

  // Avoid hiding a tall outer layout wrapper that also holds the message list.
  if (el.parentElement && el.parentElement !== root) {
    const rect = el.getBoundingClientRect();
    if (rect.height > 620) return false;
  }
  return true;
}

function extractPlainLinkText(el: HTMLElement): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isSelfPluginOrEmptyHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed === "#") return true;
  if (/^\/?plugins\/(?:executive|command)-center(?:\/|$)/i.test(trimmed)) return true;
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/plugins\/(?:executive|command)-center(?:\/|$)/i.test(trimmed)) {
    return true;
  }
  if (typeof window !== "undefined") {
    try {
      const resolved = new URL(trimmed, window.location.href);
      if (
        resolved.origin === window.location.origin &&
        resolved.pathname === window.location.pathname &&
        (!resolved.hash || resolved.hash === "#")
      ) {
        return true;
      }
    } catch {
      // Not a URL — treat as local path elsewhere.
    }
  }
  return false;
}

function isOtherCloudroomAppRoute(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  if (/^\/threads\//i.test(trimmed)) return false;
  if (/^\/plugins\/(?:executive|command)-center(?:\/|$)/i.test(trimmed)) return false;
  if (/^\/(?:Users|home|tmp|var|opt|etc|mnt|Volumes|root)\//i.test(trimmed)) return false;
  if (/\.[A-Za-z0-9]{1,8}(?:[#?].*)?$/.test(trimmed)) return false;
  return /^\/(?:projects|settings|skills|plugins|new|inbox|search|agents)(?:\/|$|\?|#)/i.test(trimmed);
}

function isBlockedUriScheme(rawHref: string, anchor?: HTMLAnchorElement | null): boolean {
  const compact = rawHref.replace(/[\u0000-\u0020]+/g, "");
  if (/^(?:javascript|vbscript|data|blob):/i.test(compact)) return true;
  const proto = anchor?.protocol?.toLowerCase() ?? "";
  return proto === "javascript:" || proto === "vbscript:" || proto === "data:" || proto === "blob:";
}

function extractInternalThreadId(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (/^\/threads\/([A-Za-z0-9_-]+)/i.test(trimmed)) {
    const relMatch = /^\/threads\/([A-Za-z0-9_-]+)/i.exec(trimmed);
    return relMatch ? relMatch[1]! : null;
  }
  if (/^https?:\/\//i.test(trimmed) && typeof window !== "undefined") {
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin !== window.location.origin) return null;
      const m = /^\/threads\/([A-Za-z0-9_-]+)/i.exec(parsed.pathname);
      return m ? m[1]! : null;
    } catch {
      return null;
    }
  }
  return null;
}

function computeOccurrenceIndex(
  container: Element,
  targetAnchor: HTMLAnchorElement,
  linkText: string,
): number {
  if (!linkText) return 0;
  const anchors = Array.from(container.querySelectorAll("a"));
  let idx = 0;
  for (const a of anchors) {
    if (a === targetAnchor) return idx;
    if (extractPlainLinkText(a) === linkText) idx += 1;
  }
  return 0;
}

function readTextExcludingCodeBlocks(el: Element): string {
  if (el.matches("pre, .room-code-highlight")) return "";
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      out += child.nodeValue ?? "";
    } else if (child.nodeType === 1) {
      const childEl = child as Element;
      if (childEl.matches("pre, .room-code-highlight")) continue;
      out += childEl.textContent ?? "";
    }
    if (out.length >= 160) break;
  }
  return out;
}

function setDirIfChanged(el: Element, nextDir: "rtl" | "ltr") {
  if (el.getAttribute("dir") !== nextDir) {
    el.setAttribute("dir", nextDir);
  }
}

function applyAutoDirectionToEditor(editor: Element, fallback: "rtl" | "ltr") {
  if (editor instanceof HTMLTextAreaElement) {
    setDirIfChanged(editor, detectFirstWordDir(editor.value, fallback));
    return;
  }
  const blocks = Array.from(
    editor.querySelectorAll(
      ":scope > p, :scope > div, :scope > li, :scope > ul > li, :scope > ol > li, :scope > h1, :scope > h2, :scope > h3, :scope > blockquote",
    ),
  );
  let firstNonEmptyDir: "rtl" | "ltr" | null = null;
  if (blocks.length > 0) {
    for (const blk of blocks) {
      const text = (blk.textContent ?? "").trim();
      const dir = detectFirstWordDir(text, fallback);
      setDirIfChanged(blk, dir);
      if (firstNonEmptyDir === null && text.length > 0) {
        firstNonEmptyDir = dir;
      }
    }
    setDirIfChanged(editor, firstNonEmptyDir ?? fallback);
  } else {
    const text = (editor.textContent ?? "").trim();
    setDirIfChanged(editor, detectFirstWordDir(text, fallback));
  }
}

function applyAutoDirectionToPreview(preview: Element, fallback: "rtl" | "ltr") {
  const blocks = preview.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, blockquote");
  for (const blk of Array.from(blocks)) {
    if (blk.closest("pre, .room-code-highlight")) continue;
    const text = readTextExcludingCodeBlocks(blk).trim();
    if (!text) continue;
    setDirIfChanged(blk, detectFirstWordDir(text, fallback));
  }
  const codeBlocks = preview.querySelectorAll("pre, .room-code-highlight");
  for (const codeEl of Array.from(codeBlocks)) {
    setDirIfChanged(codeEl, "ltr");
  }
}

function applyAutoDirectionToChatDom(root: HTMLElement, fallback: "rtl" | "ltr") {
  const textareas = root.querySelectorAll("textarea");
  for (const ta of Array.from(textareas)) {
    applyAutoDirectionToEditor(ta, fallback);
  }
  const editors = root.querySelectorAll(
    "[data-promptbox] .ProseMirror[contenteditable='true'], .ProseMirror[contenteditable='true']",
  );
  for (const editor of Array.from(editors)) {
    applyAutoDirectionToEditor(editor, fallback);
  }
  const previews = root.querySelectorAll("[data-markdown-preview]");
  for (const preview of Array.from(previews)) {
    applyAutoDirectionToPreview(preview, fallback);
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    }
  } catch {
    return false;
  }
  return false;
}

// Zero width, so code in a report still reads as it was written.
const JOINER = "\u2060";

/**
 * Opening a report must not contact a website: its pictures become links, and tags that load
 * something become plain text.
 */
function withoutWebPictures(markdown: string, ar: boolean): string {
  const asLink = (_picture: string, name: string) => `[${name.trim() || (ar ? arabic`صورة` : "Picture")}]`;
  return markdown
    .replace(/\[!\[([^\[\]\n]*)\]\([^()\n]*\)\](?=\()/g, asLink)
    .replace(/!\[([^\[\]\n]*)\](?=[([])/g, asLink)
    .replace(/!\[/g, `!${JOINER}[`)
    .replace(
      /<(?=\/?(?:img|image|picture|source|video|audio|iframe|object|embed|svg|input)\b)/gi,
      `<${JOINER}`,
    );
}

/** A Markdown report as formatted text, for the windows this plugin draws itself. */
export function ReportMarkdown({ text, locale }: { text: string; locale: "ar" | "en" }) {
  const ar = locale === "ar";
  return (
    <div
      className="cc-file-preview-md"
      dir={detectFirstWordDir(text, ar ? "rtl" : "ltr")}
      onClickCapture={(ev) => {
        const target = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
        if (!target) return;
        const rawHref = target.getAttribute("href")?.trim() ?? "";
        if (isBlockedUriScheme(rawHref, target as HTMLAnchorElement)) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      }}
    >
      <Markdown content={withoutWebPictures(text, ar)} />
    </div>
  );
}

/**
 * Delegated capture-phase click + right-click context menu interceptor and
 * first-word auto RTL/LTR observer for `<ThreadChat>` and `<Markdown>` rendered
 * inside Executive Center panels.
 */
export function InteractiveLinkBoundary({
  projectId = null,
  threadId = null,
  locale,
  className,
  hideNativeFollowUps = false,
  children,
}: InteractiveLinkBoundaryProps) {
  const navigate = useRoomNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const fallbackDir: "rtl" | "ltr" = ar ? "rtl" : "ltr";
  const boundaryRef = useRef<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewImgFailed, setPreviewImgFailed] = useState(false);
  const [previewImgRetry, setPreviewImgRetry] = useState(0);
  const [previewImgZoomed, setPreviewImgZoomed] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [contextMenu, setContextMenu] = useState<LinkContextMenuState | null>(null);
  const linkMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPreviewImgFailed(false);
    setPreviewImgRetry(0);
    setPreviewImgZoomed(false);
  }, [preview?.resolvedPath]);

  // Suppress Cloudroom's static native "Follow-ups" box inside Executive GM ONLY
  // so the real-time ExecutiveLiveFollowUps deck serves as the single source of truth.
  useEffect(() => {
    const root = boundaryRef.current;
    if (!root) return;
    if (!hideNativeFollowUps) {
      for (const el of root.querySelectorAll("[data-cc-native-followups-suppressed]")) {
        el.removeAttribute("data-cc-native-followups-suppressed");
      }
      return;
    }

    const scanAndSuppress = () => {
      // 1. Self-healing pass: strip suppression from any protected surface, shared banner stack, or wrapper containing a suppressed child.
      for (const el of root.querySelectorAll<HTMLElement>("[data-cc-native-followups-suppressed='true']")) {
        if (
          isProtectedFromSuppression(el, root) ||
          isSharedComposerStack(el) ||
          el.querySelector("[data-cc-native-followups-suppressed='true']") !== null
        ) {
          el.removeAttribute("data-cc-native-followups-suppressed");
        }
      }

      // 2. Bottom-up (innermost-first) scan so only the Follow-ups card wrapper is suppressed.
      const candidates = Array.from(root.querySelectorAll<HTMLElement>("div, section, aside"));
      for (let i = candidates.length - 1; i >= 0; i--) {
        const el = candidates[i]!;
        if (el.dataset.ccNativeFollowupsSuppressed === "true") continue;
        if (el.closest("[data-cc-native-followups-suppressed='true']") !== null) continue;
        if (el.querySelector("[data-cc-native-followups-suppressed='true']") !== null) continue;
        if (!matchesNativeFollowUpsCard(el, root)) continue;

        let target = el;
        while (
          target.parentElement &&
          target.parentElement !== root &&
          target.parentElement.children.length === 1 &&
          !isProtectedFromSuppression(target.parentElement, root) &&
          !isSharedComposerStack(target.parentElement) &&
          (target.parentElement.tagName === "SECTION" ||
            FOLLOWUPS_ARIA_RE.test((target.parentElement.getAttribute("aria-label") ?? "").trim()) ||
            target.parentElement.classList.contains("empty:hidden"))
        ) {
          const parentRect = target.parentElement.getBoundingClientRect();
          if (parentRect.height > 620) break;
          target = target.parentElement;
        }
        target.dataset.ccNativeFollowupsSuppressed = "true";
      }
    };

    scanAndSuppress();
    let rafId: number | null = null;
    let lastTimer: number | null = null;
    const scheduleScan = () => {
      if (rafId !== null || lastTimer !== null) return;
      lastTimer = window.setTimeout(() => {
        lastTimer = null;
        if (typeof window.requestAnimationFrame === "function") {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            scanAndSuppress();
          });
        } else {
          scanAndSuppress();
        }
      }, 100);
    };
    const obs = new MutationObserver((mutations) => {
      const relevant = mutations.some((m) => {
        const target = m.target instanceof Element ? m.target : m.target.parentElement;
        return !target?.closest("[data-markdown-preview]");
      });
      if (relevant) scheduleScan();
    });
    obs.observe(root, { childList: true, subtree: true });
    return () => {
      obs.disconnect();
      if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      if (lastTimer !== null) window.clearTimeout(lastTimer);
      for (const el of root.querySelectorAll("[data-cc-native-followups-suppressed]")) {
        el.removeAttribute("data-cc-native-followups-suppressed");
      }
    };
  }, [hideNativeFollowUps, threadId]);

  // Auto-detect RTL/LTR from the first word incrementally for messages and composer input.
  useEffect(() => {
    const root = boundaryRef.current;
    if (!root) return;
    let rafId: number | null = null;
    const dirtyPreviews = new Set<Element>();
    const dirtyEditors = new Set<Element>();
    let needsFullScan = false;

    const flush = () => {
      rafId = null;
      if (needsFullScan) {
        needsFullScan = false;
        dirtyPreviews.clear();
        dirtyEditors.clear();
        applyAutoDirectionToChatDom(root, fallbackDir);
        return;
      }
      for (const ed of dirtyEditors) {
        if (ed.isConnected) applyAutoDirectionToEditor(ed, fallbackDir);
      }
      dirtyEditors.clear();
      for (const pv of dirtyPreviews) {
        if (pv.isConnected) applyAutoDirectionToPreview(pv, fallbackDir);
      }
      dirtyPreviews.clear();
    };

    const schedule = () => {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(flush);
      } else {
        flush();
      }
    };

    const collectTarget = (node: Node | null) => {
      if (!node) return;
      const el = node instanceof Element ? node : node.parentElement;
      if (!el) return;
      const ed = el.closest("textarea, .ProseMirror[contenteditable='true']");
      if (ed && root.contains(ed)) {
        dirtyEditors.add(ed);
        return;
      }
      const pv = el.closest("[data-markdown-preview]");
      if (pv && root.contains(pv)) {
        dirtyPreviews.add(pv);
        return;
      }
      if (el.querySelector?.("[data-markdown-preview], .ProseMirror[contenteditable='true'], textarea")) {
        needsFullScan = true;
      }
    };

    applyAutoDirectionToChatDom(root, fallbackDir);

    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((mutations) => {
            for (const mut of mutations) {
              if (mut.type === "characterData") {
                collectTarget(mut.target);
              } else {
                collectTarget(mut.target);
                for (const added of Array.from(mut.addedNodes)) {
                  collectTarget(added);
                }
              }
            }
            if (needsFullScan || dirtyEditors.size > 0 || dirtyPreviews.size > 0) {
              schedule();
            }
          })
        : null;
    observer?.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    const onInputSync = (e: Event) => {
      const target = e.target as Element | null;
      const ed = target?.closest?.("textarea, .ProseMirror[contenteditable='true']");
      if (ed && root.contains(ed)) {
        applyAutoDirectionToEditor(ed, fallbackDir);
      }
    };
    root.addEventListener("input", onInputSync, true);
    root.addEventListener("compositionend", onInputSync, true);

    return () => {
      if (rafId !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafId);
      }
      observer?.disconnect();
      root.removeEventListener("input", onInputSync, true);
      root.removeEventListener("compositionend", onInputSync, true);
    };
  }, [fallbackDir, threadId]);

  // The link menu takes the focus while it is open and gives it back to the link.
  const linkMenuOpen = contextMenu !== null;
  useEffect(() => {
    if (!linkMenuOpen) return;
    const link = document.activeElement;
    linkMenuRef.current?.focus({ preventScroll: true });
    return () => {
      const nobodyHasFocus = !document.activeElement || document.activeElement === document.body;
      if (nobodyHasFocus && link instanceof HTMLElement) link.focus({ preventScroll: true });
    };
  }, [linkMenuOpen]);

  // What can be done with the link is known a moment later.
  useEffect(() => {
    const menu = linkMenuRef.current;
    if (menu && document.activeElement === menu) tabStops(menu)[0]?.focus({ preventScroll: true });
  }, [contextMenu?.loading]);

  // Dismiss link context menu on Escape, outside click, or when the owner scrolls. New messages also
  // move the chat, but must not take the menu away from under the finger.
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setContextMenu(null);
    };
    const onMouseDown = (e: globalThis.MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.(".cc-link-context-menu")) return;
      setContextMenu(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("wheel", close, { capture: true, passive: true });
    window.addEventListener("touchmove", close, { capture: true, passive: true });
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("touchmove", close, true);
      window.removeEventListener("resize", close);
    };
  }, [contextMenu]);

  const openExternalLink = (url: string) => {
    let safeHref: string;
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      safeHref = parsed.toString();
    } catch {
      return;
    }
    if (navigate.openUrl(safeHref)) return;
    void rpc
      .call("openExternalUrl", { url: safeHref })
      .then((res) => {
        if (!res.ok) toast.error(ownerErrorText(res.error, LINK_NOT_OPENED, ar));
      })
      .catch((err) => {
        toast.error(ownerErrorText(err, LINK_NOT_OPENED, ar));
      });
  };

  const openLocalFile = async (
    targetPath: string,
    reveal: boolean,
    meta?: { name?: string; isDirectory?: boolean },
  ) => {
    setActionBusy(true);
    try {
      const res = await rpc.call("openLocalChatFile", { path: targetPath, reveal });
      if (!res.ok) {
        toast.error(ownerErrorText(res.error, FILE_NOT_OPENED, ar));
        return;
      }
      const label = meta?.name || targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
      if (meta?.isDirectory) {
        toast.success(ar ? arabic`تم فتح المجلد: ${label}` : `Opened folder: ${label}`);
      } else if (res.action === "reveal") {
        toast.success(
          ar ? arabic`تم إظهار الملف في مستكشف الملفات: ${label}` : `Revealed in Explorer: ${label}`,
        );
      } else {
        toast.success(ar ? arabic`تم فتح الملف: ${label}` : `Opened: ${label}`);
      }
    } catch (err) {
      toast.error(ownerErrorText(err, FILE_NOT_OPENED, ar));
    } finally {
      setActionBusy(false);
    }
  };

  const routePreviewResponse = (res: ResolvedChatLink) => {
    if (!res.ok) {
      toast.error(ownerErrorText(res.error, LINK_NOT_OPENED, ar));
      return;
    }
    if (res.kind === "url" && res.resolvedUrl) {
      const tid = extractInternalThreadId(res.resolvedUrl);
      if (tid) {
        navigate.toThread(tid, { split: true });
        return;
      }
      openExternalLink(res.resolvedUrl);
      return;
    }
    if (openFilePreview(navigate, res)) return;
    if (res.kind === "external") {
      void openLocalFile(res.resolvedPath, Boolean(res.revealOnly), {
        name: res.name,
        isDirectory: res.isDirectory,
      });
      return;
    }
    setPreview({
      kind: res.kind as "markdown" | "text" | "image",
      resolvedPath: res.resolvedPath,
      name: res.name,
      ext: res.ext,
      line: res.line,
      text: res.text,
      truncated: res.truncated,
      mediaUrl: res.mediaUrl,
    });
  };

  const resolveLinkViaServer = (payload: {
    href: string;
    linkText: string;
    messageContext: string;
    occurrenceIndex: number;
  }) => {
    void rpc
      .call("resolveAndPreviewChatFile", {
        projectId,
        threadId,
        href: payload.href,
        linkText: payload.linkText,
        messageContext: payload.messageContext,
        occurrenceIndex: payload.occurrenceIndex,
      })
      .then((res) => routePreviewResponse(res))
      .catch((err) => {
        toast.error(ownerErrorText(err, LINK_NOT_OPENED, ar));
      });
  };

  const extractAnchorContext = (anchor: HTMLAnchorElement, container: Element) => {
    const contextRoot = anchor.closest("[data-markdown-preview]") ?? container;
    const linkText = extractPlainLinkText(anchor);
    const messageContext = (contextRoot.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 600);
    const occurrenceIndex = computeOccurrenceIndex(contextRoot, anchor, linkText);
    return { linkText, messageContext, occurrenceIndex };
  };

  const approveAndOpenLocalFromMenu = async (
    snap: LinkContextMenuState,
    targetPath: string,
    reveal: boolean,
    meta?: { name?: string; isDirectory?: boolean },
  ) => {
    try {
      const approved = await rpc.call("resolveAndPreviewChatFile", {
        projectId,
        threadId,
        href: snap.rawHref,
        linkText: snap.linkText,
        messageContext: snap.messageContext,
        occurrenceIndex: snap.occurrenceIndex,
        inspectOnly: false,
      });
      if (!approved.ok) {
        toast.error(ownerErrorText(approved.error, FILE_NOT_OPENED, ar));
        return;
      }
      await openLocalFile(approved.resolvedPath || targetPath, reveal, {
        name: meta?.name ?? approved.name,
        isDirectory: meta?.isDirectory ?? approved.isDirectory,
      });
    } catch (err) {
      toast.error(ownerErrorText(err, FILE_NOT_OPENED, ar));
    }
  };

  const handleClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    const rawTarget = e.target as Node | null;
    const targetEl =
      rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null;
    const anchor = targetEl?.closest("a") as HTMLAnchorElement | null;
    if (!anchor || anchor.closest("[data-cc-ignore-link-intercept]")) return;

    const rawHref = anchor.getAttribute("href")?.trim() ?? "";
    // Always block dangerous URI schemes EVEN when modifier keys (Ctrl/Shift/Cmd) are pressed.
    if (isBlockedUriScheme(rawHref, anchor)) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      return;
    }
    if (rawHref.startsWith("#") && rawHref.length > 1) return;

    const hasModifier = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
    const internalTid = extractInternalThreadId(rawHref);
    if (hasModifier) {
      // Allow browser default only for external http(s), /threads/, or other Cloudroom app routes.
      if (isOtherCloudroomAppRoute(rawHref)) return;
      if (internalTid) return;
      if (/^https?:\/\//i.test(rawHref) && !isSelfPluginOrEmptyHref(rawHref)) return;
      if (e.button !== 0) return;
      // Otherwise intercept stripped/self-plugin links so Ctrl+Click doesn't open a duplicate tab.
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      const ctx = extractAnchorContext(anchor, e.currentTarget);
      resolveLinkViaServer({ href: isSelfPluginOrEmptyHref(rawHref) ? "" : rawHref, ...ctx });
      return;
    }
    if (e.button !== 0) return;

    if (internalTid) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      navigate.toThread(internalTid, { split: true });
      return;
    }

    if (isOtherCloudroomAppRoute(rawHref)) return;

    const ctx = extractAnchorContext(anchor, e.currentTarget);

    if (isSelfPluginOrEmptyHref(rawHref)) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      resolveLinkViaServer({ href: "", ...ctx });
      return;
    }

    if (/^https?:\/\//i.test(rawHref)) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      openExternalLink(rawHref);
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent?.stopImmediatePropagation?.();
    resolveLinkViaServer({ href: rawHref, ...ctx });
  };

  const handleAuxClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    const rawTarget = e.target as Node | null;
    const targetEl =
      rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null;
    const anchor = targetEl?.closest("a") as HTMLAnchorElement | null;
    if (!anchor || anchor.closest("[data-cc-ignore-link-intercept]")) return;
    const rawHref = anchor.getAttribute("href")?.trim() ?? "";
    if (isBlockedUriScheme(rawHref, anchor)) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      return;
    }
    if (rawHref.startsWith("#") && rawHref.length > 1) return;
    if (isOtherCloudroomAppRoute(rawHref)) return;
    if (/^https?:\/\//i.test(rawHref) && !isSelfPluginOrEmptyHref(rawHref)) return;
    if (extractInternalThreadId(rawHref)) return;
    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent?.stopImmediatePropagation?.();
  };

  const handleContextMenuCapture = (e: MouseEvent<HTMLDivElement>) => {
    const rawTarget = e.target as Node | null;
    const targetEl =
      rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null;
    const anchor = targetEl?.closest("a") as HTMLAnchorElement | null;
    if (!anchor || anchor.closest("[data-cc-ignore-link-intercept]")) return;

    const rawHref = anchor.getAttribute("href")?.trim() ?? "";
    if (isBlockedUriScheme(rawHref, anchor)) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      return;
    }
    if (rawHref.startsWith("#") && rawHref.length > 1) return;
    if (isOtherCloudroomAppRoute(rawHref)) return;

    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent?.stopImmediatePropagation?.();

    const maxW = typeof window !== "undefined" ? window.innerWidth : 1200;
    const maxH = typeof window !== "undefined" ? window.innerHeight : 800;
    const x = Math.max(8, Math.min(e.clientX, maxW - 288));
    const y = Math.max(8, Math.min(e.clientY, maxH - 242));
    const ctx = extractAnchorContext(anchor, e.currentTarget);
    const threadIdMatch = extractInternalThreadId(rawHref);

    if (threadIdMatch) {
      setContextMenu({
        x,
        y,
        rawHref,
        ...ctx,
        loading: false,
        resolved: {
          ok: true,
          kind: "url",
          resolvedPath: "",
          resolvedUrl: rawHref,
          name: ctx.linkText || rawHref,
          ext: "",
          line: null,
        },
        isThreadRouteId: threadIdMatch,
      });
      return;
    }

    if (/^https?:\/\//i.test(rawHref) && !isSelfPluginOrEmptyHref(rawHref)) {
      setContextMenu({
        x,
        y,
        rawHref,
        ...ctx,
        loading: false,
        resolved: {
          ok: true,
          kind: "url",
          resolvedPath: "",
          resolvedUrl: rawHref,
          name: ctx.linkText || rawHref,
          ext: "",
          line: null,
        },
        isThreadRouteId: null,
      });
      return;
    }

    const requestHref = isSelfPluginOrEmptyHref(rawHref) ? "" : rawHref;
    const menuSeed: LinkContextMenuState = {
      x,
      y,
      rawHref: requestHref,
      ...ctx,
      loading: true,
      resolved: null,
      isThreadRouteId: null,
    };
    setContextMenu(menuSeed);

    void rpc
      .call("resolveAndPreviewChatFile", {
        projectId,
        threadId,
        href: requestHref,
        linkText: ctx.linkText,
        messageContext: ctx.messageContext,
        occurrenceIndex: ctx.occurrenceIndex,
        inspectOnly: true,
      })
      .then((res) => {
        setContextMenu((prev) =>
          prev && prev.x === x && prev.y === y && prev.linkText === ctx.linkText
            ? {
                ...prev,
                loading: false,
                resolved: res,
                isThreadRouteId:
                  res.kind === "url" && res.resolvedUrl
                    ? extractInternalThreadId(res.resolvedUrl)
                    : null,
              }
            : prev,
        );
      })
      .catch((err) => {
        setContextMenu((prev) =>
          prev && prev.x === x && prev.y === y
            ? {
                ...prev,
                loading: false,
                resolved: {
                  ok: false,
                  kind: "external",
                  resolvedPath: "",
                  name: ctx.linkText,
                  ext: "",
                  line: null,
                  error: String(err).slice(0, 120),
                },
              }
            : prev,
        );
      });
  };

  const resolvedMenu = contextMenu?.resolved ?? null;
  const menuIsLocal = Boolean(resolvedMenu?.ok && resolvedMenu.resolvedPath);
  const menuIsUrl = Boolean(resolvedMenu?.ok && resolvedMenu.kind === "url" && resolvedMenu.resolvedUrl);
  const menuExt = (resolvedMenu?.ext ?? "").toLowerCase();
  const menuIsPackageOrScript = menuIsLocal && !resolvedMenu?.isDirectory && PACKAGE_OR_SCRIPT_EXTS.has(menuExt);
  const menuCopyTarget = menuIsLocal
    ? resolvedMenu!.resolvedPath
    : menuIsUrl
      ? resolvedMenu!.resolvedUrl!
      : "";

  const contextMenuNode = contextMenu ? (
        <div
          ref={linkMenuRef}
          className="cc-link-context-menu"
          role="menu"
          tabIndex={-1}
          aria-label={ar ? arabic`خيارات الرابط` : "Link options"}
          aria-busy={contextMenu.loading}
          dir={ar ? "rtl" : "ltr"}
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          data-cc-ignore-link-intercept="true"
          onKeyDown={(e) => {
            // The link gets the focus back, and the browser goes on from there.
            if (e.key === "Tab") setContextMenu(null);
            else menuKeys(e);
          }}
        >
          {contextMenu.loading ? (
            <div className="cc-link-context-status">
              {ar ? arabic`جاري فحص الرابط...` : "Resolving link..."}
            </div>
          ) : resolvedMenu && !resolvedMenu.ok ? (
            <div className="cc-link-context-status cc-link-context-err" role="alert">
              {ownerErrorText(resolvedMenu.error, LINK_NOT_OPENED, ar)}
            </div>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className="cc-link-context-item"
                onClick={() => {
                  const snap = contextMenu;
                  setContextMenu(null);
                  if (snap.isThreadRouteId) {
                    navigate.toThread(snap.isThreadRouteId, { split: true });
                    return;
                  }
                  if (resolvedMenu?.kind === "url" && resolvedMenu.resolvedUrl) {
                    openExternalLink(resolvedMenu.resolvedUrl);
                    return;
                  }
                  resolveLinkViaServer({
                    href: snap.rawHref,
                    linkText: snap.linkText,
                    messageContext: snap.messageContext,
                    occurrenceIndex: snap.occurrenceIndex,
                  });
                }}
              >
                {menuIsPackageOrScript
                  ? ar
                    ? arabic`إظهار الحزمة في المجلد`
                    : "Reveal package in folder"
                  : resolvedMenu?.isDirectory
                    ? ar
                      ? arabic`فتح المجلد`
                      : "Open folder"
                    : ar
                      ? arabic`معاينة / فتح`
                      : "Open / Preview"}
              </button>

              {menuIsLocal ? (
                <button
                  type="button"
                  role="menuitem"
                  className="cc-link-context-item"
                  onClick={() => {
                    const snap = contextMenu;
                    const targetPath = resolvedMenu!.resolvedPath;
                    const name = resolvedMenu!.name;
                    const isDir = resolvedMenu!.isDirectory;
                    setContextMenu(null);
                    void approveAndOpenLocalFromMenu(snap, targetPath, true, { name, isDirectory: isDir });
                  }}
                >
                  {ar ? arabic`إظهار في المجلد` : "Reveal in folder"}
                </button>
              ) : null}

              {menuIsUrl && !contextMenu.isThreadRouteId ? (
                <button
                  type="button"
                  role="menuitem"
                  className="cc-link-context-item"
                  onClick={() => {
                    const url = resolvedMenu!.resolvedUrl!;
                    setContextMenu(null);
                    openExternalLink(url);
                  }}
                >
                  {ar ? arabic`فتح في المتصفح الافتراضي` : "Open in default browser"}
                </button>
              ) : null}

              {menuIsLocal && !menuIsPackageOrScript ? (
                <button
                  type="button"
                  role="menuitem"
                  className="cc-link-context-item"
                  onClick={() => {
                    const snap = contextMenu;
                    const targetPath = resolvedMenu!.resolvedPath;
                    const name = resolvedMenu!.name;
                    const isDir = resolvedMenu!.isDirectory;
                    setContextMenu(null);
                    void approveAndOpenLocalFromMenu(snap, targetPath, false, { name, isDirectory: isDir });
                  }}
                >
                  {ar ? arabic`فتح في التطبيق الافتراضي` : "Open in default app"}
                </button>
              ) : null}

              {menuCopyTarget ? (
                <button
                  type="button"
                  role="menuitem"
                  className="cc-link-context-item"
                  onClick={() => {
                    setContextMenu(null);
                    void copyTextToClipboard(menuCopyTarget).then((ok) => {
                      if (ok) {
                        toast.success(
                          menuIsLocal
                            ? ar
                              ? arabic`تم نسخ المسار الفعلي`
                              : "Copied real path"
                            : ar
                              ? arabic`تم نسخ الرابط`
                              : "Copied link",
                        );
                      } else {
                        toast.error(ar ? arabic`تعذّر النسخ للحافظة` : "Could not copy to clipboard");
                      }
                    });
                  }}
                >
                  {menuIsLocal
                    ? ar
                      ? arabic`نسخ المسار`
                      : "Copy path"
                    : ar
                      ? arabic`نسخ الرابط`
                      : "Copy link"}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null;

  const previewIsPackageOrScript = preview
    ? PACKAGE_OR_SCRIPT_EXTS.has(preview.ext.toLowerCase())
    : false;

  const previewModalNode = preview ? (
        <div
          className="cc-modal-backdrop"
          dir={ar ? "rtl" : "ltr"}
          data-cc-ignore-link-intercept="true"
        >
          <div
            className="cc-modal-dialog cc-modal-dialog-wide"
            role="dialog"
            aria-label={ar ? arabic`معاينة ${preview.name}` : `Preview ${preview.name}`}
          >
            <div className="cc-row-between">
              <div className="cc-chip-row">
                <h3 className="cc-section-title" dir={detectFirstWordDir(preview.name, fallbackDir)}>
                  {preview.name}
                </h3>
                {preview.line ? (
                  <span className="cc-meta-chip cc-ltr-num">L{preview.line}</span>
                ) : null}
                {preview.truncated ? (
                  <span className="cc-meta-chip">
                    {ar ? arabic`معاينة جزئية` : "Truncated preview"}
                  </span>
                ) : null}
              </div>
              <div className="cc-row-actions">
                {preview.kind === "image" && preview.mediaUrl && !previewImgFailed ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => setPreviewImgZoomed((z) => !z)}
                  >
                    {previewImgZoomed
                      ? ar
                        ? arabic`ملاءمة للشاشة`
                        : "Fit screen"
                      : "100%"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-lightbox-close"
                  onClick={() => setPreview(null)}
                >
                  {ar ? arabic`إغلاق` : "Close"}
                </button>
              </div>
            </div>

            <div className="cc-file-preview-path" dir="ltr">
              <span className="cc-item-notes cc-ltr-num">{preview.resolvedPath}</span>
            </div>

            <div className="cc-file-preview-body">
              {preview.kind === "image" && preview.mediaUrl ? (
                previewImgFailed ? (
                  <div className="cc-lightbox-fallback" role="status">
                    <span className="cc-ev-fallback-title">
                      {ar ? arabic`تعذّر عرض الصورة` : "Image preview unavailable"}
                    </span>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-ev-mini-btn"
                      onClick={() => {
                        setPreviewImgFailed(false);
                        setPreviewImgRetry((n) => n + 1);
                      }}
                    >
                      {ar ? arabic`إعادة المحاولة` : "Retry"}
                    </button>
                  </div>
                ) : (
                  <div
                    className={
                      previewImgZoomed
                        ? "cc-lightbox-stage cc-lightbox-stage-zoomed"
                        : "cc-lightbox-stage"
                    }
                  >
                    <img
                      src={
                        previewImgRetry > 0
                          ? `${preview.mediaUrl}&r=${previewImgRetry}`
                          : preview.mediaUrl
                      }
                      alt={preview.name}
                      className={
                        previewImgZoomed
                          ? "cc-file-preview-img cc-lightbox-img-zoomed"
                          : "cc-file-preview-img"
                      }
                      onClick={() => setPreviewImgZoomed((z) => !z)}
                      onError={() => setPreviewImgFailed(true)}
                    />
                  </div>
                )
              ) : preview.kind === "markdown" ? (
                <ReportMarkdown text={preview.text ?? ""} locale={locale} />
              ) : (
                <pre className="cc-file-preview-pre" dir="ltr">
                  {preview.text ?? ""}
                </pre>
              )}
            </div>

            <div className="cc-modal-actions">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={actionBusy}
                onClick={() => void openLocalFile(preview.resolvedPath, true)}
              >
                {ar ? arabic`إظهار في المجلد` : "Reveal in folder"}
              </button>
              {!previewIsPackageOrScript ? (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={actionBusy}
                  onClick={() => void openLocalFile(preview.resolvedPath, false)}
                >
                  {ar ? arabic`فتح في التطبيق الافتراضي` : "Open in default app"}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null;

  return (
    <div
      ref={boundaryRef}
      className={className ? `cc-chat-link-boundary ${className}` : "cc-chat-link-boundary"}
      data-thread-id={threadId ?? undefined}
      data-cc-hide-native-followups={hideNativeFollowUps ? "true" : undefined}
      onClickCapture={handleClickCapture}
      onAuxClickCapture={handleAuxClickCapture}
      onContextMenuCapture={handleContextMenuCapture}
    >
      {children}
      {contextMenuNode && typeof document !== "undefined"
        ? createPortal(contextMenuNode, document.body)
        : contextMenuNode}
      <ModalPortal
        open={previewModalNode !== null}
        onClose={() => setPreview(null)}
        closeDisabled={actionBusy}
      >
        {previewModalNode}
      </ModalPortal>
    </div>
  );
}

type InteractiveThreadChatProps = {
  threadId: string;
  projectId?: string | null;
  locale: "ar" | "en";
  permissionPolicy?: "inherit" | "editable";
  hideNativeFollowUps?: boolean;
};

export function InteractiveThreadChat({
  threadId,
  projectId = null,
  locale,
  permissionPolicy = "inherit",
  hideNativeFollowUps = false,
}: InteractiveThreadChatProps) {
  return (
    <InteractiveLinkBoundary
      projectId={projectId}
      threadId={threadId}
      locale={locale}
      className="cc-thread-chat-fill"
      hideNativeFollowUps={hideNativeFollowUps}
    >
      <ThreadChat
        key={threadId}
        threadId={threadId}
        variant="compact"
        layout="contained"
        permissionPolicy={permissionPolicy}
      />
    </InteractiveLinkBoundary>
  );
}
