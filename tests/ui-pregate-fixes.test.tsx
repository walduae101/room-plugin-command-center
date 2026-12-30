// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(path.resolve(__dirname, "../app.css"), "utf-8");

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

describe("light-mode AA text tokens", () => {
  const root = block(":root");
  const success = root.match(/--cc-success-fg:\s*(#[0-9a-f]{6})/i)?.[1] ?? "";
  const warn = root.match(/--cc-warn-fg:\s*(#[0-9a-f]{6})/i)?.[1] ?? "";

  it("meets 4.5:1 on the light surface", () => {
    expect(contrast(success, "#f4f4f4")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(warn, "#f4f4f4")).toBeGreaterThanOrEqual(4.5);
    // Measured tinted pill backgrounds from the pre-gate audit.
    expect(contrast(success, "#d4e6d5")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(warn, "#ebded3")).toBeGreaterThanOrEqual(4.5);
  });

  it("has its own value in light, dark and overnight; the look of Windows itself changes nothing", () => {
    expect(new Set(css.match(/--cc-success-fg:\s*#[0-9a-f]{6};/g)).size).toBe(2);
    expect(css.match(/--cc-success-fg:\s*#[0-9a-f]{6};/g)).toHaveLength(3);
    expect(new Set(css.match(/--cc-warn-fg:\s*#[0-9a-f]{6};/g)).size).toBe(3);
    expect(css).not.toContain("prefers-color-scheme");
    expect(block(".cc-harness-regime-redeem")).toContain("color: var(--cc-warn-fg);");
  });
});
