// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import { recordChangeRequest } from "../src/server/review-rounds";

let root = "";
let db: ExecutiveCenterDb;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-review-"));
  db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_alpha", name: "Alpha" }]);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const attach = (name: string, text: string, kind: "file" | "image" = "file") => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return { id: name, kind, label: name, path: file, url: null, mimeType: null, sizeBytes: text.length, caption: "" };
};

async function promptFor(taskId: string): Promise<string> {
  const complete = vi.fn(async (_args: { prompt: string }) => ({ verdict: "pass", confidence: 95, summary: "Checked.", gaps: [] }));
  const room = {
    sdk: { threads: { events: { list: async () => [] } } },
    log: { warn: () => {}, info: () => {} },
    experimental_aiServices: { complete },
  };
  await evaluateTaskWithCritic(room as never, db, db.getTask(taskId)!);
  return complete.mock.calls[0]![0].prompt;
}

it("the reviewer reads the end of an attached log, not only its name", async () => {
  const task = db.createTask({ projectId: "proj_alpha", title: "Form" });
  const log = `${"noise ".repeat(2_000)}\nTests 952 passed (952)`;
  db.addEvidence({ taskId: task.id, summary: "Tests ran.", attachments: [attach("suite.log", log), attach("shot.png", "PIXELS", "image")] });
  const prompt = await promptFor(task.id);
  expect(prompt).toContain("Tests 952 passed (952)");
  expect(prompt).toContain("characters left out");
  expect(prompt).not.toContain("PIXELS");
  expect(prompt.length).toBeLessThan(12_000);
});

it("records come before reports, and what is left out is said", async () => {
  const task = db.createTask({ projectId: "proj_alpha", title: "Form" });
  const reports = Array.from({ length: 7 }, (_, i) => attach(`report-${i}.md`, `Report ${i}`));
  db.addEvidence({ taskId: task.id, summary: "Done.", attachments: [...reports, attach("run.log", "exit 0")] });
  const prompt = await promptFor(task.id);
  expect(prompt).toContain("exit 0");
  expect(prompt).toContain("2 more attached text files");
});

it("no keys, no secrets, and a lost file is no proof", async () => {
  const task = db.createTask({ projectId: "proj_alpha", title: "Form" });
  const lost = attach("lost.log", "gone");
  fs.rmSync(lost.path);
  db.addEvidence({
    taskId: task.id,
    summary: "Done.",
    attachments: [attach(".ssh/id.txt", "PRIVATE KEY"), attach("run.log", "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok"), lost],
  });
  const prompt = await promptFor(task.id);
  expect(prompt).not.toContain("PRIVATE KEY");
  expect(prompt).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  expect(prompt).toContain("lost.log\n[could not be read]");
});

it("a second review knows what the first one asked for", async () => {
  const task = db.createTask({ projectId: "proj_alpha", title: "Form" });
  db.addEvidence({ taskId: task.id, summary: "Done." });
  expect(await promptFor(task.id)).not.toContain("already sent back");
  recordChangeRequest(db, task.id, "critic", { summary: "The button does nothing", details: "" });
  db.addEvidence({ taskId: task.id, summary: "The button works." });
  const prompt = await promptFor(task.id);
  expect(prompt).toContain("already sent back");
  expect(prompt).toContain("The button does nothing");
});
