// @vitest-environment node
/**
 * Release guards (VISION_COVERAGE G1):
 * 1) The client bundle never pulls in zod: no zod import in app.tsx, src/app/**, or any
 *    module reachable from app.tsx through value (non `import type`) relative imports.
 * 2) dist/app.js stays within the 850 KB budget.
 * 3) dist/*.js contains 0 non-Western digits (Arabic-Indic / Extended Arabic-Indic).
 * The dist checks skip with an explicit reason only when dist/app.js is missing
 * (the QA gate builds before running the suite).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_ENTRY = path.join(ROOT, "app.tsx");
const APP_DIR = path.join(ROOT, "src", "app");
const DIST_DIR = path.join(ROOT, "dist");
const DIST_APP = path.join(DIST_DIR, "app.js");
// Strictest reading of "850 KB" (decimal); also satisfies the 850 KiB reading.
const APP_BUNDLE_BUDGET_BYTES = 850_000;

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

/** Every `from "zod"` / `import("zod")` / `require("zod")`, including subpaths like "zod/v4". */
const ZOD_IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']zod(?:\/[^"']*)?["']/m;

/** Relative specifiers of value imports/re-exports (type-only imports are erased by the bundler). */
function valueRelativeImports(src: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\n;])\s*(import|export)\s+(type\s+)?(?:[^"';]*?\sfrom\s*)?["'](\.[^"']*)["']/g;
  for (const m of src.matchAll(re)) {
    if (m[2]) continue;
    out.push(m[3]!);
  }
  for (const m of src.matchAll(/\bimport\s*\(\s*["'](\.[^"']*)["']\s*\)/g)) out.push(m[1]!);
  return out;
}

function resolveModule(fromFile: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs"].map((ext) => base + ext),
    ...["index.ts", "index.tsx", "index.js"].map((f) => path.join(base, f)),
  ];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile()) ?? null;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(tsx?|jsx?|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("Release constraints", () => {
  describe("client bundle has no zod", () => {
    it("app.tsx and src/app/** never import zod", () => {
      const files = [APP_ENTRY, ...listSourceFiles(APP_DIR)];
      expect(files.length).toBeGreaterThan(1);
      const offenders = files
        .filter((f) => ZOD_IMPORT_RE.test(stripComments(readFileSync(f, "utf8"))))
        .map(rel);
      expect(offenders, `zod imported in client source: ${offenders.join(", ")}`).toEqual([]);
    });

    it("no module reachable from app.tsx via value imports imports zod", () => {
      const seen = new Set<string>();
      const parents = new Map<string, string>();
      const queue = [APP_ENTRY];
      const offenders: string[] = [];
      while (queue.length > 0) {
        const file = queue.shift()!;
        if (seen.has(file)) continue;
        seen.add(file);
        const src = stripComments(readFileSync(file, "utf8"));
        if (ZOD_IMPORT_RE.test(src)) {
          const chain: string[] = [];
          for (let f: string | undefined = file; f; f = parents.get(f)) chain.unshift(rel(f));
          offenders.push(chain.join(" -> "));
        }
        for (const spec of valueRelativeImports(src)) {
          const target = resolveModule(file, spec);
          if (!target || /\.(css|svg|png|json)$/.test(target) || seen.has(target)) continue;
          if (!parents.has(target)) parents.set(target, file);
          queue.push(target);
        }
      }
      // Sanity: the walk actually followed the client graph into src/app and src/shared.
      expect([...seen].some((f) => f.startsWith(APP_DIR))).toBe(true);
      expect(offenders, `zod reaches the client bundle via:\n${offenders.join("\n")}`).toEqual([]);
    });

    it("detector self-check: catches real imports, ignores comments and type-only edges", () => {
      expect(ZOD_IMPORT_RE.test(`import { z } from "zod";`)).toBe(true);
      expect(ZOD_IMPORT_RE.test(`import * as z from 'zod/v4';`)).toBe(true);
      expect(ZOD_IMPORT_RE.test(`const z = await import("zod");`)).toBe(true);
      expect(ZOD_IMPORT_RE.test(`import "zod";`)).toBe(true);
      expect(ZOD_IMPORT_RE.test(stripComments(`/** Zero-zod */\n// from "zod"\nconst a = 1;`))).toBe(false);
      expect(ZOD_IMPORT_RE.test(`import { zodLike } from "./zodish";`)).toBe(false);
      expect(valueRelativeImports(`import type { A } from "../shared/model";\nimport { b } from "../shared/ui-model";`))
        .toEqual(["../shared/ui-model"]);
    });
  });

  const hasDist = existsSync(DIST_APP);
  const SKIP_REASON = "dist/app.js not found: run `npm run build` first (the QA gate builds before tests)";
  if (!hasDist) console.warn(`[release-constraints] SKIPPING dist checks: ${SKIP_REASON}`);

  describe.skipIf(!hasDist)(`built bundle${hasDist ? "" : ` (skipped: ${SKIP_REASON})`}`, () => {
    it(`dist/app.js is <= ${APP_BUNDLE_BUDGET_BYTES} bytes (850 KB)`, () => {
      const size = statSync(DIST_APP).size;
      expect(size, `dist/app.js is ${size} bytes, budget ${APP_BUNDLE_BUDGET_BYTES}`).toBeLessThanOrEqual(
        APP_BUNDLE_BUDGET_BYTES,
      );
    });

    it("dist/*.js contains 0 non-Western digits", () => {
      const files = readdirSync(DIST_DIR).filter((f) => f.endsWith(".js"));
      expect(files).toContain("app.js");
      const offenders: string[] = [];
      for (const f of files) {
        const text = readFileSync(path.join(DIST_DIR, f), "utf8");
        const re = /[\u0660-\u0669\u06F0-\u06F9]/g;
        let count = 0;
        let first = -1;
        for (const m of text.matchAll(re)) {
          if (first < 0) first = m.index!;
          count += 1;
        }
        if (count > 0) {
          const line = text.slice(0, first).split("\n").length;
          offenders.push(`dist/${f}: ${count} non-Western digit(s), first at line ${line}`);
        }
      }
      expect(offenders, offenders.join("\n")).toEqual([]);
    });
  });
});
