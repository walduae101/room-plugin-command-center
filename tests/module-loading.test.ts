import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const fromPlugin = createRequire(path.join(ROOT, "package.json"));
const nameOf = (file: string) => path.relative(ROOT, file).replaceAll("\\", "/");
const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

type Exports = Record<PropertyKey, unknown>;

/**
 * Cloudroom loads the server files one after the other. Where two files import each other, a value that is read
 * while its file is still loading is silently undefined there. Neither the type check nor the other tests see it.
 */
function findEarlyReads(entry: string): string[] {
  const loaded = new Map<string, { exports: Exports; loading: boolean }>();
  const early = new Set<string>();

  function load(file: string, importer: string): Exports {
    const known = loaded.get(file);
    if (known) {
      if (!known.loading) return known.exports;
      return new Proxy(known.exports, {
        get(target, key) {
          const value = target[key];
          if (known.loading && value === undefined && typeof key === "string" && key !== "__esModule") {
            early.add(`${nameOf(importer)} reads ${key} of ${nameOf(file)}`);
          }
          return value;
        },
      });
    }
    const state = { exports: {} as Exports, loading: true };
    loaded.set(file, state);
    const source = readFileSync(file, "utf8");
    if (file.endsWith(".json")) {
      state.exports = { default: JSON.parse(source), ...JSON.parse(source) };
    } else {
      const { outputText } = ts.transpileModule(source, {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      const meta = { url: pathToFileURL(file).href, filename: file, dirname: path.dirname(file) };
      const run = new Function("exports", "require", "importMeta", outputText.replaceAll("import.meta", "importMeta"));
      run(state.exports, (id: string) => {
        if (!id.startsWith(".")) return fromPlugin(id);
        const base = path.resolve(path.dirname(file), id);
        const target = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find(isFile);
        if (!target) throw new Error(`${nameOf(file)} imports ${id}, which does not exist`);
        return load(target, file);
      }, meta);
    }
    state.loading = false;
    return state.exports;
  }

  load(path.join(ROOT, entry), entry);
  return [...early].sort();
}

it("no server file reads a value of a file that is still loading", () => {
  expect(findEarlyReads("server.ts")).toEqual([]);
}, 60_000);
