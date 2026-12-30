import type { DesignOption } from "../shared/ui-model";
import { arabic } from "../shared/arabic";

const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;

function safeHex(val: string | undefined, fallback: string): string {
  return val && HEX_RE.test(val) ? val : fallback;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const UNSAFE_SVG_RE =
  /<!\s*(?:DOCTYPE|ENTITY)\b|<\?(?!xml(?:\s|\?>))|<\s*\/?\s*(?!svg\b)[a-z0-9_-]+:[a-z0-9_-]+|<\s*\/?\s*(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|object|embed|audio|video|image|feimage|handler|listener|discard|meta|link|base|a|style|use|animate|animatemotion|animatetransform|set)\b|(?:^|[\s"'/])on[a-z][a-z0-9_-]*\s*=|\s+xml:base\s*=|@import|expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:|-moz-binding/i;

export function sanitizeSvgMarkup(raw: string): string | null {
  const trimmed = raw.trim();
  const stripped = trimmed
    .replace(/^\uFEFF/, "")
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  if (!/^<svg[\s>]/i.test(stripped)) return null;
  if (UNSAFE_SVG_RE.test(trimmed)) return null;
  const hrefRe = /(?:^|\s)(?:[a-z0-9_-]+:)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(trimmed)) !== null) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (/&#/.test(val) || (val.length > 0 && !val.startsWith("#"))) return null;
  }
  const urlCalls = trimmed.match(/url\s*\(([^)]*)\)/gi) ?? [];
  const rawUrlCount = trimmed.match(/url\s*\(/gi)?.length ?? 0;
  if (rawUrlCount !== urlCalls.length) return null;
  for (const call of urlCalls) {
    const inner = call
      .slice(call.indexOf("(") + 1, -1)
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2");
    if (!inner.startsWith("#")) return null;
  }
  if (!/xmlns\s*=/i.test(trimmed)) {
    return trimmed.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return trimmed;
}

function toSvgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function buildPreviewImageUrl(filePath: string): string {
  return `/api/v1/plugins/executive-center/http/preview-image?path=${encodeURIComponent(filePath)}`;
}

/**
 * Generates a crisp 320x200 wireframe preview SVG strictly from a DesignOption's
 * palette, layout hint, title, and tags so every design card displays a visual reference.
 */
function buildDesignMockupSvgDataUri(
  opt: Pick<DesignOption, "title" | "palette" | "layout" | "tags">,
  ar: boolean,
): string {
  const c0 = safeHex(opt.palette[0], "#1f2937");
  const c1 = safeHex(opt.palette[1], "#4d88f7");
  const c2 = safeHex(opt.palette[2], "#10a37f");
  const c3 = safeHex(opt.palette[3], "#f3f4f6");
  const layoutText = `${opt.layout} ${opt.tags.join(" ")} ${opt.title}`.toLowerCase();

  const isSidebar = /side|rail|nav|شريط|جانبي/.test(layoutText);
  const isSplit = /split|two|dual|منقسم|عمود/.test(layoutText);
  const isMobile = /mobile|tab|bottom|جوال|هاتف|بلاط/.test(layoutText);

  const shortTitle = escapeXml(opt.title.slice(0, 22));
  const chips = opt.tags.slice(0, 3);

  let body = "";
  if (isMobile) {
    body = `
      <rect x="102" y="22" width="116" height="146" rx="14" fill="#0f1115" stroke="${c1}" stroke-opacity="0.6" stroke-width="2"/>
      <rect x="114" y="34" width="92" height="20" rx="6" fill="${c0}" fill-opacity="0.9"/>
      <rect x="114" y="60" width="92" height="40" rx="8" fill="${c1}" fill-opacity="0.28"/>
      <rect x="114" y="106" width="42" height="26" rx="6" fill="${c2}" fill-opacity="0.35"/>
      <rect x="164" y="106" width="42" height="26" rx="6" fill="${c3}" fill-opacity="0.16"/>
      <rect x="114" y="138" width="92" height="18" rx="9" fill="${c0}" fill-opacity="0.7"/>
      <circle cx="134" cy="147" r="4" fill="${c1}"/>
      <circle cx="160" cy="147" r="4" fill="${c2}"/>
      <circle cx="186" cy="147" r="4" fill="${c3}" fill-opacity="0.6"/>
    `;
  } else if (isSidebar) {
    body = `
      <rect x="20" y="24" width="280" height="142" rx="10" fill="#111419" stroke="${c3}" stroke-opacity="0.16"/>
      <rect x="${ar ? 228 : 20}" y="24" width="72" height="142" rx="10" fill="${c0}" fill-opacity="0.82"/>
      <rect x="${ar ? 238 : 30}" y="42" width="52" height="8" rx="4" fill="${c1}"/>
      <rect x="${ar ? 238 : 30}" y="58" width="44" height="6" rx="3" fill="${c3}" fill-opacity="0.35"/>
      <rect x="${ar ? 238 : 30}" y="72" width="48" height="6" rx="3" fill="${c3}" fill-opacity="0.25"/>
      <rect x="${ar ? 32 : 104}" y="36" width="184" height="40" rx="8" fill="${c1}" fill-opacity="0.22"/>
      <rect x="${ar ? 32 : 104}" y="84" width="88" height="36" rx="8" fill="${c2}" fill-opacity="0.28"/>
      <rect x="${ar ? 128 : 200}" y="84" width="88" height="36" rx="8" fill="${c3}" fill-opacity="0.12"/>
      <rect x="${ar ? 32 : 104}" y="128" width="184" height="26" rx="6" fill="${c3}" fill-opacity="0.08"/>
    `;
  } else if (isSplit) {
    body = `
      <rect x="20" y="24" width="280" height="142" rx="10" fill="#111419" stroke="${c3}" stroke-opacity="0.16"/>
      <rect x="32" y="36" width="124" height="118" rx="8" fill="${c0}" fill-opacity="0.72"/>
      <rect x="44" y="48" width="90" height="10" rx="4" fill="${c1}"/>
      <rect x="44" y="66" width="100" height="40" rx="6" fill="${c1}" fill-opacity="0.24"/>
      <rect x="44" y="114" width="60" height="16" rx="8" fill="${c2}"/>
      <rect x="166" y="36" width="122" height="54" rx="8" fill="${c2}" fill-opacity="0.25"/>
      <rect x="166" y="98" width="122" height="56" rx="8" fill="${c3}" fill-opacity="0.12"/>
    `;
  } else {
    body = `
      <rect x="20" y="24" width="280" height="142" rx="10" fill="#111419" stroke="${c3}" stroke-opacity="0.16"/>
      <rect x="20" y="24" width="280" height="24" rx="10" fill="${c0}" fill-opacity="0.88"/>
      <circle cx="38" cy="36" r="5" fill="${c1}"/>
      <rect x="52" y="33" width="76" height="6" rx="3" fill="${c3}" fill-opacity="0.65"/>
      <rect x="32" y="58" width="256" height="40" rx="8" fill="${c1}" fill-opacity="0.22"/>
      <rect x="44" y="69" width="110" height="8" rx="4" fill="${c3}" fill-opacity="0.85"/>
      <rect x="44" y="83" width="70" height="9" rx="4.5" fill="${c2}"/>
      <rect x="32" y="106" width="80" height="48" rx="8" fill="${c0}" fill-opacity="0.65"/>
      <rect x="120" y="106" width="80" height="48" rx="8" fill="${c2}" fill-opacity="0.28"/>
      <rect x="208" y="106" width="80" height="48" rx="8" fill="${c3}" fill-opacity="0.12"/>
    `;
  }

  const chipRow = chips
    .map((t, i) => {
      const label = escapeXml(t.slice(0, 12));
      const x = ar ? 298 - i * 70 - 62 : 22 + i * 70;
      return `<rect x="${x}" y="176" width="62" height="16" rx="8" fill="${c0}" fill-opacity="0.9"/><text x="${x + 31}" y="187" text-anchor="middle" font-family="system-ui,sans-serif" font-size="8" fill="${c3}">${label}</text>`;
    })
    .join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" width="320" height="200">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c0}" stop-opacity="0.32"/>
        <stop offset="100%" stop-color="#0b0d11"/>
      </linearGradient>
    </defs>
    <rect width="320" height="200" fill="url(#bg)"/>
    ${body}
    <rect x="0" y="0" width="320" height="20" fill="#090b0f" fill-opacity="0.65"/>
    <text x="${ar ? 308 : 12}" y="13.5" text-anchor="${ar ? "end" : "start"}" font-family="system-ui,sans-serif" font-size="10" font-weight="600" fill="${c3}">${shortTitle}</text>
    ${chipRow}
  </svg>`;

  return toSvgDataUri(svg);
}

export function resolveDesignPreview(
  opt: DesignOption,
  ar: boolean,
): { src: string; isReal: boolean; badge: string } {
  if (opt.previewPath) {
    return {
      src: buildPreviewImageUrl(opt.previewPath),
      isReal: true,
      badge: ar ? arabic`صورة التصميم` : "The design",
    };
  }
  if (opt.previewSvg) {
    const clean = sanitizeSvgMarkup(opt.previewSvg);
    if (clean) {
      return {
        src: toSvgDataUri(clean),
        isReal: true,
        badge: ar ? arabic`صورة التصميم` : "The design",
      };
    }
  }
  return {
    src: buildDesignMockupSvgDataUri(opt, ar),
    isReal: false,
    badge: ar ? arabic`رسم تقريبي` : "Rough sketch",
  };
}
