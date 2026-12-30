/* Reads a stylesheet and judges its colours the way a browser does. For the tests about the look of the board. */

export type Decl = { prop: string; value: string; line: number };
export type Rule = { selector: string; at: string; decls: Decl[]; line: number };
export type Vars = Record<string, string>;
type Rgba = [number, number, number, number];

/** Every rule with the at-rules around it (`at`), without comments, with the line it starts on. */
export function parseCss(text: string): Rule[] {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const rules: Rule[] = [];
  const open: Rule[] = [];
  let piece = "";
  let line = 1;
  let start = 1;
  let brackets = 0;
  for (const ch of clean) {
    if (ch === "\n") line++;
    if (ch === "(") brackets++;
    if (ch === ")") brackets--;
    if (brackets > 0 || !"{};".includes(ch)) {
      if (!piece.trim()) start = line;
      piece += ch;
      continue;
    }
    const words = piece.replace(/\s+/g, " ").trim();
    piece = "";
    if (ch === "{") {
      open.push({ selector: words, at: open.map((o) => o.selector).join(" "), decls: [], line: start });
      continue;
    }
    if (words && open.length > 0) {
      const colon = words.indexOf(":");
      open[open.length - 1].decls.push({ prop: words.slice(0, colon).trim(), value: words.slice(colon + 1).trim(), line: start });
    }
    if (ch === "}") {
      const done = open.pop();
      if (done && !done.selector.startsWith("@") && !done.at.includes("@keyframes")) rules.push(done);
    }
  }
  return rules;
}

/** Splits at commas that are not inside brackets. */
export function splitList(text: string): string[] {
  return text.split(/,(?![^()]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^()]*)*\))/).map((part) => part.trim());
}

const linear = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const encoded = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

function toOklab([red, green, blue]: number[]): number[] {
  const [r, g, b] = [linear(red), linear(green), linear(blue)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function fromOklab([light, a, b]: number[]): number[] {
  const l = (light + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (light - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (light - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => encoded(Math.min(1, Math.max(0, v))));
}

/** The colour behind a value: hex, rgb(), white, black, transparent, var() with fallback, color-mix(). Null when it is none. */
export function colour(value: string, vars: Vars): Rgba | null {
  const text = value.trim();
  if (text === "transparent" || text === "none") return [0, 0, 0, 0];
  if (text === "white") return [255, 255, 255, 1];
  if (text === "black") return [0, 0, 0, 1];
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    const [r, g, b, a] = [0, 2, 4, 6].map((i) => parseInt(full.slice(i, i + 2) || "ff", 16));
    return [r, g, b, a / 255];
  }
  const rgb = /^rgba?\(([^)]*)\)$/.exec(text)?.[1];
  if (rgb) {
    const [r, g, b, a = 1] = rgb.split(/[\s,/]+/).filter(Boolean).map(Number);
    return [r, g, b, a];
  }
  if (text.startsWith("var(")) {
    const [name, ...fallback] = splitList(text.slice(4, -1));
    const found = vars[name] !== undefined && vars[name] !== "initial" ? colour(vars[name], vars) : null;
    return found ?? (fallback.length > 0 ? colour(fallback.join(", "), vars) : null);
  }
  if (!text.startsWith("color-mix(")) return null;
  const [space, ...parts] = splitList(text.slice(10, -1));
  const shares = parts.map((part) => /^(.*?)(?:\s+([\d.]+)%)?$/.exec(part));
  const [one, two] = shares.map((share) => colour(share?.[1] ?? "", vars));
  if (!one || !two) return null;
  const first = shares[0]?.[2] ? Number(shares[0][2]) / 100 : shares[1]?.[2] ? 1 - Number(shares[1][2]) / 100 : 0.5;
  const second = shares[1]?.[2] ? Number(shares[1][2]) / 100 : 1 - first;
  const alpha = one[3] * first + two[3] * second;
  if (alpha === 0) return [0, 0, 0, 0];
  const oklab = space.includes("oklab");
  const [a, b] = oklab ? [toOklab(one), toOklab(two)] : [one, two];
  const mixed = [0, 1, 2].map((i) => (a[i] * one[3] * first + b[i] * two[3] * second) / alpha);
  const [red, green, blue] = oklab ? fromOklab(mixed) : mixed;
  // Shares that make less than 100% together leave the rest transparent.
  return [red, green, blue, Math.min(1, alpha)];
}

const over = (top: Rgba, ground: Rgba): Rgba => [
  top[0] * top[3] + ground[0] * (1 - top[3]),
  top[1] * top[3] + ground[1] * (1 - top[3]),
  top[2] * top[3] + ground[2] * (1 - top[3]),
  1,
];

const luminance = (c: Rgba) => 0.2126 * linear(c[0]) + 0.7152 * linear(c[1]) + 0.0722 * linear(c[2]);

/** WCAG contrast of `value` on the layers under it, the lowest layer first. NaN when a value is no colour. */
export function contrast(value: string, layers: string[], vars: Vars): number {
  const front = colour(value, vars);
  const back = layers.map((layer) => colour(layer, vars));
  if (!front || back.some((layer) => !layer)) return Number.NaN;
  const ground = (back as Rgba[]).reduce((under, layer) => over(layer, under));
  const [high, low] = [luminance(over(front, ground)), luminance(ground)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

/** Cloudroom's own colours, read from the running program on 28 December 2026. */
const HOST = {
  light: {
    canvas: "#f4f4f4", background: "#f4f4f4", card: "#f4f4f4", popover: "#f4f4f4", sidebar: "#f0f0f0", "sidebar-accent": "#e3e3e3",
    foreground: "#333333", muted: "#dddddd", "muted-foreground": "#525252", "subtle-foreground": "#636363", accent: "#e3e3e3",
    secondary: "#e3e3e3", "state-hover": "rgba(51, 51, 51, 0.059)", border: "#d6d6d6", input: "#b6b6b6", primary: "#bfff00",
    "primary-foreground": "#010101", "primary-text": "#bfff00", ring: "#bfff00", destructive: "#a5000f",
  },
  dark: {
    canvas: "#101010", background: "#101010", card: "#101010", popover: "#101010", sidebar: "#161616", "sidebar-accent": "#222222",
    foreground: "#c1c1c1", muted: "#282828", "muted-foreground": "#b7b7b7", "subtle-foreground": "#989898", accent: "#232323",
    secondary: "#232323", "state-hover": "rgba(189, 189, 189, 0.137)", border: "#2d2d2d", input: "#434343", primary: "#bfff00",
    "primary-foreground": "#0e0e0e", "primary-text": "#bfff00", ring: "#bfff00", destructive: "#cc323d",
  },
};

/** What every variable holds inside the board, per look. The night look can lie on a light and on a dark Cloudroom. */
export function looks(rules: Rule[]): Record<"light" | "dark" | "night" | "night on light", Vars> {
  const host = (look: keyof typeof HOST): Vars => Object.fromEntries(Object.entries(HOST[look]).map(([name, value]) => [`--${name}`, value]));
  const own = (selector: RegExp): Vars =>
    Object.fromEntries(rules.filter((r) => !r.at && selector.test(r.selector)).flatMap((r) => r.decls).filter((d) => d.prop.startsWith("--")).map((d) => [d.prop, d.value]));
  const ring = rules.flatMap((r) => r.decls).find((d) => d.prop === "--ring" && d.value.includes("--cc-host-ring"))?.value ?? "var(--cc-host-ring)";
  const inside = (vars: Vars): Vars => ({ ...vars, "--cc-host-ring": vars["--ring"], "--ring": ring });
  const light = { ...host("light"), ...own(/^:root/) };
  const dark = { ...host("dark"), ...own(/^:root/), ...own(/^\.dark/) };
  const night = own(/^\[data-cc-overnight="true"\] :is\(\.cc-shell, /);
  return { light: inside(light), dark: inside(dark), night: inside({ ...dark, ...night }), "night on light": inside({ ...light, ...night }) };
}
