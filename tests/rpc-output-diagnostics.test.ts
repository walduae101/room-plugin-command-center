// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import plugin, { describeRpcOutputIssues } from "../server";
import { ExecutiveCenterDb } from "../src/server/db";

const SECRET = "sk-live-SHOULD-NEVER-BE-LOGGED";

function brokenSnapshot() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_alpha", name: "Alpha", gitRemoteUrl: null }]);
  for (let i = 0; i < 7; i += 1) db.createTask({ projectId: "proj_alpha", title: `Task ${i}` });
  const snapshot = db.getSnapshot();
  return {
    valid: snapshot,
    broken: {
      ...snapshot,
      tasks: snapshot.tasks.map((t) => ({ ...t, stage: `${SECRET}` })),
    },
  };
}

describe("describeRpcOutputIssues", () => {
  it("returns null for a valid getBoardSnapshot output", () => {
    const { valid } = brokenSnapshot();
    expect(describeRpcOutputIssues("getBoardSnapshot", { snapshot: valid })).toBeNull();
  });

  it("names at most the first 5 failing paths with codes and never the values", () => {
    const { broken } = brokenSnapshot();
    const line = describeRpcOutputIssues("getBoardSnapshot", { snapshot: broken })!;
    expect(line).toContain("getBoardSnapshot");
    expect(line).toContain("7 issue(s)");
    expect(line.match(/snapshot\.tasks\.\d+\.stage/g)).toEqual([
      "snapshot.tasks.0.stage", "snapshot.tasks.1.stage", "snapshot.tasks.2.stage",
      "snapshot.tasks.3.stage", "snapshot.tasks.4.stage",
    ]);
    expect(line.match(/snapshot\.tasks\.\d+\.stage \[[a-z_]+\]/g)).toHaveLength(5);
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain("Task 0");
  });

  it("keeps data-derived record keys out of diagnostic paths", () => {
    const { valid } = brokenSnapshot();
    const line = describeRpcOutputIssues("getBoardSnapshot", {
      snapshot: { ...valid, costSummaryByProject: { [SECRET]: null } },
    });
    expect(line).toContain("snapshot.costSummaryByProject.* [invalid_type]");
    expect(line).not.toContain(SECRET);
  });
});

describe("getBoardSnapshot logs output validation failures", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("logs the first 5 paths without values when the snapshot breaks the schema", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-rpcdiag-"));
    tempDirs.push(dir);
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        projects: { list: async () => [] },
      } as never,
    });
    const errorSpy = vi.spyOn(bb.log, "error");
    await plugin(bb);
    try {
      const { broken } = brokenSnapshot();
      vi.spyOn(ExecutiveCenterDb.prototype, "getSnapshot").mockReturnValue(broken as never);
      // The host may reject the invalid output itself; the diagnostic log must exist either way.
      await harness.behavior.callRpc("getBoardSnapshot", null).catch(() => undefined);
      const lines = errorSpy.mock.calls.map((c) => String(c[0]));
      const diag = lines.find((l) => l.startsWith("rpc output validation failed for getBoardSnapshot"));
      expect(diag).toBeDefined();
      expect(diag!.match(/snapshot\.tasks\.\d+\.stage \[[a-z_]+\]/g)).toHaveLength(5);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
