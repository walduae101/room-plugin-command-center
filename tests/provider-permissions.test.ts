import Database from "better-sqlite3";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { spawnWithSmartFailover } from "../src/server/orchestrator";
import { forgetPermissionModesForTest } from "../src/server/provider-permissions";
import type { ModelChoiceEntry } from "../src/shared/ui-model";

const gemini: ModelChoiceEntry = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high", permissionMode: null };
const claude: ModelChoiceEntry = { providerId: "claude-code", model: "claude-opus-5-5[1m]", reasoningLevel: "high", permissionMode: null };

type Start = { providerId: string; permissionMode?: string };

/** The provider of the first model knows only `modes`. Every other one knows all three. */
function start(modes: string[]) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  const started: Start[] = [];
  const warn = vi.fn();
  const spawn = async ({ providerId, permissionMode }: Start) => {
    started.push({ providerId, permissionMode });
    if (providerId === gemini.providerId && !modes.includes(permissionMode ?? "")) {
      throw new Error(`HTTP 400: Provider ${providerId} only supports ${modes.join(", ")} permission mode.`);
    }
    return { id: `thr_${started.length}`, environmentId: "env_1" };
  };
  const room = { log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }, realtime: { publish: vi.fn() }, sdk: { threads: { spawn } } } as unknown as RoomPluginApi;
  const once = async (wanted: string) => {
    started.length = 0;
    const baseArgs = { projectId: "proj_a", environment: { type: "project-default" }, title: "Task", visibility: "hidden", pluginMetadata: {}, prompt: "do it" };
    const { usedChoice } = await spawnWithSmartFailover({ room, db, baseArgs, candidates: [gemini, claude], fallbackPerm: wanted } as never);
    return { used: usedChoice?.providerId, started: [...started] };
  };
  return { once, warn };
}

describe("a provider that does not know every permission mode", () => {
  beforeEach(forgetPermissionModesForTest);

  it("starts the first model of his list with the nearest mode that allows no more, and asks only once", async () => {
    const { once, warn } = start(["accept-edits", "full"]);
    expect(await once("auto")).toEqual({
      used: "acp-antigravity",
      started: [{ providerId: "acp-antigravity", permissionMode: "auto" }, { providerId: "acp-antigravity", permissionMode: "accept-edits" }],
    });
    expect((await once("auto")).started).toEqual([{ providerId: "acp-antigravity", permissionMode: "accept-edits" }]);
    expect((await once("full")).started).toEqual([{ providerId: "acp-antigravity", permissionMode: "full" }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("never gets more than the owner allows: the next model starts instead", async () => {
    const { once } = start(["full"]);
    expect(await once("auto")).toEqual({
      used: "claude-code",
      started: [{ providerId: "acp-antigravity", permissionMode: "auto" }, { providerId: "claude-code", permissionMode: "auto" }],
    });
    expect((await once("auto")).started).toEqual([{ providerId: "claude-code", permissionMode: "auto" }]);
  });
});
