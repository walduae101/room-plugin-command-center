// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findOnlyCopy } from "../src/server/only-copies";
import { git } from "./merge-train-fixture";
import { commitFile, makeRepository } from "./workspaces-fixture";

let root = "";
let project = "";
let folder = "";
const put = (base: string, name: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
  fs.writeFileSync(path.join(base, name), text);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-only-"));
  project = makeRepository(path.join(root, "project"));
  commitFile(project, ".gitignore", ".env*\nnode_modules/\ndist-mobile/\n*.log\nrecordings/\n");
  folder = path.join(root, "work");
  git(project, "worktree", "add", "-q", "-b", "task", folder);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

it("a folder with nothing but what tools make again may go", async () => {
  put(folder, "node_modules/x/index.js", "1");
  put(folder, "dist-mobile/app.js", "1");
  put(folder, "emulator.log", "1");
  expect(await findOnlyCopy(folder, project)).toBeNull();
});

it("settings with keys hold it back, unless the project has the same ones", async () => {
  put(folder, ".env.local", "KEY=a");
  expect(await findOnlyCopy(folder, project)).toBe(".env.local");
  put(project, ".env.local", "KEY=b");
  expect(await findOnlyCopy(folder, project)).toBe(".env.local");
  put(project, ".env.local", "KEY=a");
  expect(await findOnlyCopy(folder, project)).toBeNull();
});

it("so does a recording, until a report has its own copy", async () => {
  put(folder, "recordings/أول تشغيل.mp4", "film");
  expect(await findOnlyCopy(folder, project)).toBe("recordings/أول تشغيل.mp4");
  const real = fs.realpathSync(path.join(folder, "recordings/أول تشغيل.mp4"));
  expect(await findOnlyCopy(folder, project, new Set([real]))).toBeNull();
});
