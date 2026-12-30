// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { selectAdaptiveModelCandidates } from "../src/server/adaptive-router";
import { ExecutiveCenterDb } from "../src/server/db";
import { fullEffort, isFullEffort } from "../src/server/efforts";
import { allAtFullEffort, followOrder, inOrder, withEffort } from "../src/server/model-order";
import { clearAccountTelemetryStateForTest, discoverAllProviderCatalogs } from "../src/server/provider-telemetry";
import {
  getEnabledAutoModelPlan,
  modelKey,
  sanitizeSmartHarnessPolicy,
  type AutoModelPlanEntry,
  type ModelOrder,
  type ProviderCatalogGroup,
  type SmartHarnessPolicy,
} from "../src/shared/ui-model";
import { OWNER_LIST as LIST, REAL_MODELS, listedModel, ownerEntry as entry, providersDouble } from "./models-fixture";

const NOBODY: ProviderCatalogGroup[] = [];
const FREE = listedModel("opencode/big-pickle", "Big Pickle", "low medium high", "medium", "Free and unlimited");

let db: ExecutiveCenterDb;
let providers: ProviderCatalogGroup[];

const saved = (patch: Partial<SmartHarnessPolicy> = {}) =>
  db.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: LIST, ...patch });
const names = (plan: readonly AutoModelPlanEntry[] = db.getSmartHarnessPolicy().autoModelPlan) => plan.map((e) => e.model);
const put = (order: ModelOrder) => db.setSmartHarnessPolicy(inOrder(db.getSmartHarnessPolicy(), order, providers));
const change = (patch: Partial<SmartHarnessPolicy>) =>
  db.setSmartHarnessPolicy(followOrder(db.getSmartHarnessPolicy(), patch));

beforeEach(async () => {
  clearAccountTelemetryStateForTest();
  db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  for (const providerId of ["codex", "claude-code", "acp-antigravity", "acp-opencode"]) {
    db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: true });
  }
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: { providers: providersDouble({ offered: { ...REAL_MODELS, "acp-opencode": [FREE] } }) },
  } as unknown as RoomPluginApi;
  ({ providers } = await discoverAllProviderCatalogs(room, db, { force: true }));
});
afterEach(() => clearAccountTelemetryStateForTest());

describe("the order of his models", () => {
  it("strongest first: strong before middling before light, and uncensored after all of them", () => {
    saved();
    put("strongest");
    expect(names()).toEqual([
      "gpt-6.3-astra",
      "claude-opus-5-6",
      "claude-fable-5-2",
      "gemini-4-neon",
      "claude-fable-5-1",
      "gpt-6.2-astra",
      "claude-opus-5-5[1m]",
      "claude-opus-5-5",
      "gemini-4-carbon",
      "gpt-6.2-sol",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "gemini-4-hydrogen",
      "uncensored/kimi-k3-1-pro-abliterated",
      "uncensored/glm-5-4-uncensored",
      "uncensored/amazon-ergo-abliterated",
      "uncensored/deepseek-v4-1-flash-1214-uncensored",
    ]);
  });

  it("a newer strong model never stands under the older one of its family, wherever he had put them", () => {
    const place = (model: string) => names().indexOf(model);
    const old = ["claude-fable-5-1", "gpt-6.2-astra", "claude-opus-5-5[1m]", "claude-opus-5-5"];
    // Also before any provider has answered, from the list that stands in for them.
    for (const answered of [true, false]) {
      if (!answered) clearAccountTelemetryStateForTest();
      for (const order of ["strongest", "balanced"] as const) {
        saved({ autoModelPlan: [...LIST].sort((a, b) => Number(old.includes(b.model)) - Number(old.includes(a.model))) });
        put(order);
        expect(place("claude-fable-5-2")).toBeLessThan(place("claude-fable-5-1"));
        expect(place("claude-opus-5-6")).toBeLessThan(Math.min(place("claude-opus-5-5"), place("claude-opus-5-5[1m]")));
        expect(place("gpt-6.3-astra")).toBeLessThan(place("gpt-6.2-astra"));
        // The families keep the places he gave them, and nothing is lost.
        expect(names().slice(0, 4)).toEqual(["claude-fable-5-2", "gpt-6.3-astra", "claude-opus-5-6", "claude-opus-5-5[1m]"]);
        expect(names()).toHaveLength(LIST.length);
      }
    }
  });

  it("free first: the free ones, then light before strong; paid and uncensored ones stay last", () => {
    saved({ autoModelPlan: [...LIST.slice(0, 3), entry("cloudroom-agent", "cloudroom/any", "high"), ...LIST.slice(9, 14), entry("acp-opencode", "opencode/big-pickle", "high")] });
    put("free");
    expect(names()).toEqual([
      "opencode/big-pickle",
      "gemini-4-hydrogen",
      "gpt-6.2-sol",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "gpt-6.3-astra",
      "claude-opus-5-6",
      "claude-fable-5-2",
      "cloudroom/any",
      "uncensored/deepseek-v4-1-flash-1214-uncensored",
    ]);
  });

  it.each(["strongest", "balanced", "free"] as const)(
    "%s adds no model, loses none, changes no effort and no switch, and his own order comes back",
    (order) => {
      const mine = LIST.map((e, i) => ({ ...e, enabled: i !== 4 }));
      saved({ autoModelPlan: mine });
      put(order);
      const sort = (plan: readonly AutoModelPlanEntry[]) => [...plan].sort((a, b) => modelKey(a).localeCompare(modelKey(b)));
      expect(sort(db.getSmartHarnessPolicy().autoModelPlan)).toEqual(sort(mine));
      put("own");
      expect(db.getSmartHarnessPolicy().autoModelPlan).toEqual(mine);
      expect(db.getSmartHarnessPolicy().modelOrder).toBe("own");
    },
  );

  it("goes from one rule to the next without forgetting his own order", () => {
    saved();
    put("strongest");
    put("free");
    put("balanced");
    put("own");
    expect(names()).toEqual(names(LIST));
  });

  it("a model he moves makes the order his own; one he adds or takes out leaves the rule", () => {
    saved();
    put("strongest");
    const now = db.getSmartHarnessPolicy().autoModelPlan;
    change({ autoModelPlan: [now[3]!, ...now.filter((_, i) => i !== 3)] });
    expect(db.getSmartHarnessPolicy().modelOrder).toBe("own");
    expect(names()[0]).toBe("gemini-4-neon");

    put("strongest");
    change({ autoModelPlan: [...db.getSmartHarnessPolicy().autoModelPlan, entry("claude-code", "claude-opus-5", "auto")] });
    expect(db.getSmartHarnessPolicy().modelOrder).toBe("strongest");
    // Among the strong ones, after those he had before it.
    expect(names().indexOf("claude-opus-5")).toBe(8);
    change({ autoModelPlan: db.getSmartHarnessPolicy().autoModelPlan.filter((e) => e.model !== "gemini-4-neon") });
    expect(db.getSmartHarnessPolicy().modelOrder).toBe("strongest");
    put("own");
    expect(names().at(-1)).toBe("claude-opus-5");
    expect(names()).not.toContain("gemini-4-neon");
  });

  it("a change of effort or of a switch is no change of the order", () => {
    saved();
    put("strongest");
    change({ autoModelPlan: db.getSmartHarnessPolicy().autoModelPlan.map((e, i) => (i === 0 ? { ...e, reasoningEffort: "low", enabled: false } : e)) });
    expect(db.getSmartHarnessPolicy().modelOrder).toBe("strongest");
    expect(names()[0]).toBe("gpt-6.3-astra");
  });

  it("without a list: balanced keeps every model, another rule makes a list of what his subscriptions offer", () => {
    put("balanced");
    expect(db.getSmartHarnessPolicy()).toMatchObject({ autoModelPlanMode: "auto_all", modelOrder: "balanced", autoModelPlan: [] });
    put("strongest");
    const { autoModelPlanMode, autoModelPlan } = db.getSmartHarnessPolicy();
    expect(autoModelPlanMode).toBe("strict_allowlist");
    const strength = autoModelPlan.map((e) => providers.flatMap((g) => g.models).find((m) => modelKey(m) === modelKey(e))!.tier);
    expect(strength).toEqual([...strength].sort((a, b) => ["frontier", "standard", "economy"].indexOf(a) - ["frontier", "standard", "economy"].indexOf(b)));
    expect(new Set(strength).size).toBe(3);
    expect(autoModelPlan.length).toBe(providers.flatMap((g) => (g.ready ? g.models : [])).filter((m) => !m.isUncensored && !m.isCloudCreditsBilled).length);
    expect(autoModelPlan.every((e) => e.reasoningEffort === "auto" && e.enabled !== false)).toBe(true);
  });

  it("changes nothing while no provider has answered yet", () => {
    const before = db.getSmartHarnessPolicy();
    expect(inOrder(before, "strongest", NOBODY)).toEqual({});
    expect(withEffort(before, "full", NOBODY)).toEqual({});
  });

  it("what an older version saved means: his own order, with the balance he had chosen", () => {
    const { modelOrder: _order, ownOrder: _own, ...older } = saved();
    expect(sanitizeSmartHarnessPolicy(older)).toMatchObject({ modelOrder: "own", ownOrder: [], allowSmartRerankWithinPlan: true });
    expect(sanitizeSmartHarnessPolicy({ ...older, modelOrder: "fastest", ownOrder: [1, "codex::gpt-6.3-astra"] })).toMatchObject({
      modelOrder: "own",
      ownOrder: ["codex::gpt-6.3-astra"],
    });
  });
});

describe("which model a piece of work gets", () => {
  const first = (riskLevel: "low" | "high") =>
    selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "p1",
      riskLevel,
      attemptIndex: 0,
      stageName: riskLevel === "low" ? "Verify" : "Implement",
    }).candidates.map((c) => c.model);

  it("balanced: easy work goes to a lighter model, hard work to a stronger one", () => {
    saved({ autoModelPlan: [LIST[1]!, LIST[10]!, LIST[12]!] });
    put("balanced");
    expect(first("high")[0]).toBe("claude-opus-5-6");
    expect(first("low")[0]).not.toBe("claude-opus-5-6");
  });

  it("balanced differs from strongest first in a long list too: the light ones stand at its end", () => {
    saved();
    put("strongest");
    expect(first("low")[0]).toBe("gpt-6.3-astra");
    put("balanced");
    expect(first("low")[0]).toBe("gemini-4-hydrogen");
    expect(first("high")[0]).toBe("gpt-6.3-astra");
  });

  it.each(["strongest", "free"] as const)("%s: the order alone decides, also when he balances his own", (order) => {
    saved({ autoModelPlan: [LIST[1]!, LIST[10]!, LIST[12]!], allowSmartRerankWithinPlan: true });
    put(order);
    expect(first("low")[0]).toBe(names()[0]);
    expect(first("high")[0]).toBe(names()[0]);
    put("own");
    expect(db.getSmartHarnessPolicy().allowSmartRerankWithinPlan).toBe(true);
  });

  it("Fable is one of the strong models: easy work does not go to it before Opus", () => {
    saved({ autoModelPlan: [LIST[1]!, LIST[2]!] });
    expect(first("low")[0]).toBe("claude-opus-5-6");
    expect(first("high")[0]).toBe("claude-opus-5-6");
  });
});

describe("the effort of all models", () => {
  it("the highest effort each model has; ways of working on are left as he chose them", () => {
    saved({ autoModelPlan: LIST.map((e) => ({ ...e, reasoningEffort: e.reasoningEffort === "ultracode" ? "ultracode" : "low" })) });
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(false);
    db.setSmartHarnessPolicy(withEffort(db.getSmartHarnessPolicy(), "full", providers));
    const effort = (model: string) => db.getSmartHarnessPolicy().autoModelPlan.find((e) => e.model === model)?.reasoningEffort;
    expect(effort("gpt-6.3-astra")).toBe("ultra");
    expect(effort("claude-opus-5-6")).toBe("ultracode");
    expect(effort("claude-sonnet-5-6")).toBe("max");
    expect(effort("gemini-4-neon")).toBe("xhigh");
    expect(effort("gemini-4-carbon")).toBe("high");
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(true);
    expect(db.getSnapshot().modelsAtFullEffort).toBe(true);
  });

  it("his own list already stands at the highest effort, except where a provider offers more", () => {
    saved();
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(true);
  });

  it.each(["own", "strongest"] as const)("one that joins them comes in at its highest effort, and leaves it with them (%s)", (order) => {
    saved();
    put(order);
    const joins = (model: string) => change({ autoModelPlan: [...db.getSmartHarnessPolicy().autoModelPlan, entry("codex", model, "auto")] });
    const effort = (model: string) => db.getSmartHarnessPolicy().autoModelPlan.find((e) => e.model === model)?.reasoningEffort;
    joins("gpt-6-luna");
    expect(effort("gpt-6-luna")).toBe("max");
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(true);
    // Before the switch was on some worked with less. They get that back, and the new one follows the work.
    db.setSmartHarnessPolicy(withEffort(db.getSmartHarnessPolicy(), "auto", providers, { "codex::gpt-6.3-astra": "low" }));
    expect([effort("gpt-6.3-astra"), effort("gpt-6-luna")]).toEqual(["low", "auto"]);
    joins("gpt-6-sol");
    expect(effort("gpt-6-sol")).toBe("auto");
  });

  it("off again: as hard as each piece of work needs", () => {
    saved();
    db.setSmartHarnessPolicy(withEffort(db.getSmartHarnessPolicy(), "auto", providers));
    expect(new Set(db.getSmartHarnessPolicy().autoModelPlan.map((e) => e.reasoningEffort))).toEqual(new Set(["auto"]));
    expect(names()).toEqual(names(LIST));
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(false);
  });

  it("never lowers a model whose effort is higher than what its provider names today", () => {
    // Its provider names "high" as the highest.
    saved({ autoModelPlan: [{ ...LIST.find((e) => e.model === "gemini-4-carbon")!, reasoningEffort: "ultra" }] });
    db.setSmartHarnessPolicy(withEffort(db.getSmartHarnessPolicy(), "full", providers));
    expect(db.getSmartHarnessPolicy().autoModelPlan[0]!.reasoningEffort).toBe("ultra");
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(true);
    expect(isFullEffort("ultra", ["low", "high"])).toBe(true);
    expect(isFullEffort("high", ["low", "high", "max"])).toBe(false);
  });

  it("a model that is switched off does not count, and an empty list is not at full effort", () => {
    saved({ autoModelPlan: [LIST[0]!, { ...LIST[3]!, reasoningEffort: "low", enabled: false }] });
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(true);
    saved({ autoModelPlan: [] });
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(false);
  });

  it("without a list it makes one and keeps the balance between easy and hard work", () => {
    db.setSmartHarnessPolicy(withEffort(db.getSmartHarnessPolicy(), "full", providers));
    expect(db.getSmartHarnessPolicy()).toMatchObject({ autoModelPlanMode: "strict_allowlist", modelOrder: "balanced" });
    expect(getEnabledAutoModelPlan(db.getSmartHarnessPolicy()).length).toBeGreaterThan(10);
    expect(allAtFullEffort(db.getSmartHarnessPolicy())).toBe(true);
  });

  it("knows the highest of what a provider offers", () => {
    expect(fullEffort(["low", "medium", "high", "xhigh", "ultracode", "max"])).toBe("max");
    expect(fullEffort(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])).toBe("ultra");
    expect(fullEffort([])).toBeNull();
    expect(isFullEffort("auto", [])).toBe(true);
    expect(isFullEffort("auto", ["low", "high"])).toBe(false);
  });
});

describe("one press from the settings", () => {
  it("sorts, tells it once in the diary and hands the new board back", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cc-order-"));
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        projects: { list: () => new Promise(() => undefined) },
        providers: providersDouble({ offered: { ...REAL_MODELS } }),
      } as never,
    });
    try {
      const board = new ExecutiveCenterDb(bb.storage.database() as never);
      board.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: LIST });
      await plugin(bb);
      const call = async (name: string, input: unknown) =>
        (await harness.behavior.callRpc(name, input)) as { policy: SmartHarnessPolicy; snapshot: { modelsAtFullEffort?: boolean } };
      const sorted = await call("setModelOrder", { order: "strongest" });
      expect(sorted.policy).toMatchObject({ modelOrder: "strongest" });
      expect(sorted.policy.autoModelPlan).toHaveLength(LIST.length);
      const efforts = ({ policy }: { policy: SmartHarnessPolicy }) => policy.autoModelPlan.map((e) => e.reasoningEffort);
      const auto = await call("setModelEffort", { all: "auto" });
      expect(auto.snapshot.modelsAtFullEffort).toBe(false);
      expect(new Set(efforts(auto))).toEqual(new Set(["auto"]));
      const full = await call("setModelEffort", { all: "full" });
      expect(full.snapshot.modelsAtFullEffort).toBe(true);
      // Every model by itself, as he had set it: also a way of working on.
      expect(efforts(full)).toEqual(efforts(sorted));
      const byHand = await call("updateSmartHarnessPolicy", {
        policy: { autoModelPlan: full.policy.autoModelPlan.map((e, i) => (i % 2 ? { ...e, reasoningEffort: "low" } : e)) },
      });
      expect(byHand.snapshot.modelsAtFullEffort).toBe(false);
      expect((await call("setModelEffort", { all: "full" })).snapshot.modelsAtFullEffort).toBe(true);
      expect(efforts(await call("setModelEffort", { all: "auto" }))).toEqual(efforts(byHand));
      const moved = await call("updateSmartHarnessPolicy", {
        policy: { autoModelPlan: [...full.policy.autoModelPlan].reverse() },
      });
      expect(moved.policy.modelOrder).toBe("own");
      await expect(call("setModelOrder", { order: "fastest" })).rejects.toThrow();
      const told = board.getSnapshot().activity.filter((a) => a.kind === "smart_harness_policy_updated");
      expect(told).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
