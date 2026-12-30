// @vitest-environment node
/** A sign-in that only the owner can do is a card of its own, and goes by itself once he has done it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectCatalogOrCustomMcp, resetCapabilityCacheForTest } from "../src/server/capability-registry";
import { earlierAnswers } from "../src/server/earlier-answers";
import { raiseWorkerObstacle } from "../src/server/escalations";
import { clearPhonePushCooldowns } from "../src/server/phone-push";
import { clearAccountTelemetryStateForTest, setCachedTelemetryForTest } from "../src/server/provider-telemetry";
import { requestAgentTakeoverHandoff } from "../src/server/takeover";
import { ownerQueue } from "../src/shared/owner-queue";
import { closeTeams, MINUTE, settle, teamAtNoon, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
const forget = () => {
  resetCapabilityCacheForTest();
  clearAccountTelemetryStateForTest();
  setCachedTelemetryForTest(null);
  clearPhonePushCooldowns();
};
beforeEach(forget);
afterEach(async () => {
  await closeTeams();
  forget();
});

const cardsOf = async (team: Team) => ownerQueue(await team.board()).waiting;
const signInsOf = async (team: Team) => (await cardsOf(team)).filter((item) => item.kind === "sign_in");
/** What he was told about a card, on the screen. */
const newsOf = (team: Team, key: string) => team.notices().filter((notice) => notice.key === key);

type State = "ready" | "unauthenticated" | "expired" | "unknown";
/** Cloudroom with three providers. The first two are on his own list, or only the first. */
function withProviders(team: Team, states: Record<string, State>, own: readonly string[]) {
  team.cloudroom().stub("system.config", async () => ({}));
  team.cloudroom().stub("system.providerStates", async (args?: { providerId?: string }) => {
    const all = Object.entries(states).map(([providerId, status]) => ({
      providerId,
      displayName: { codex: "Codex", "claude-code": "Claude Code", cursor: "Cursor" }[providerId]!,
      status,
      statusMessage: null,
    }));
    return { providers: args?.providerId ? all.filter((p) => p.providerId === args.providerId) : all };
  });
  team.db.setSmartHarnessPolicy({
    autoModelPlanMode: "strict_allowlist",
    autoModelPlan: own.map((providerId) => ({ providerId, model: `${providerId}-large`, reasoningEffort: "auto", enabled: true })),
  });
}

describe("a provider on his own list that is signed out", () => {
  it("is one card and one call to his phone, until he is signed in again", async () => {
    const team = await teamAtNoon();
    team.db.setGmThreadId("thr_boss");
    const states: Record<string, State> = { codex: "expired", "claude-code": "ready", cursor: "unauthenticated" };
    withProviders(team, states, ["codex", "claude-code"]);

    await team.check();
    const [card, ...others] = await signInsOf(team);
    expect(others).toEqual([]);
    expect(card).toMatchObject({ key: "sign_in_provider:codex", projectId: null, taskId: null, holds: 0 });
    expect(card).toMatchObject({ signIn: { kind: "provider", ref: "codex", name: "Codex", stopsAll: false } });
    expect(newsOf(team, card!.key)).toHaveLength(1);
    expect(team.pushes.map((push) => `${push.title} ${push.text}`).join()).toContain("Codex");

    const calls = team.pushes.length;
    for (let i = 0; i < 4; i += 1) await team.check(6 * MINUTE);
    expect((await signInsOf(team)).map((item) => item.since)).toEqual([card!.since]);
    expect(team.pushes).toHaveLength(calls);
    expect(newsOf(team, card!.key)).toHaveLength(1);

    states.codex = "ready";
    const { snapshot } = await team.rpc("checkSignIns");
    expect(ownerQueue(snapshot).waiting).toEqual([]);

    // A new day, a new sign-in.
    states.codex = "unauthenticated";
    await team.check(6 * MINUTE);
    expect(await signInsOf(team)).toHaveLength(1);
    expect(team.pushes).toHaveLength(calls + 1);
  });

  it("stays a card while nobody knows better, also after a restart", async () => {
    const team = await teamAtNoon();
    const states: Record<string, State> = { codex: "unauthenticated", "claude-code": "ready" };
    withProviders(team, states, ["codex", "claude-code"]);
    await team.check();
    const [card] = await signInsOf(team);
    states.codex = "unknown";
    await team.check(6 * MINUTE);
    expect(await signInsOf(team)).toEqual([card]);
    await team.restart();
    expect(await signInsOf(team)).toEqual([card]);
    states.codex = "ready";
    withProviders(team, states, ["codex", "claude-code"]);
    await team.check(6 * MINUTE);
    expect(await signInsOf(team)).toEqual([]);
  });

  it("holds up everything that needs a model when none of his others can work", async () => {
    const team = await teamAtNoon();
    withProviders(team, { codex: "unauthenticated", "claude-code": "ready" }, ["codex"]);
    await team.check();
    const task = team.db.createTask({ projectId: "proj_atlas", title: "Build the shop", ownerKind: "agent" });
    await team.rpc("dispatchTask", { taskId: task.id, force: true });
    await team.check();
    expect(team.db.getTask(task.id)!.startWait?.code).toBe("provider_wait");
    const [card] = await signInsOf(team);
    expect(card).toMatchObject({ signIn: { stopsAll: true } });
    expect(card!.holds).toBeGreaterThanOrEqual(1);
    // That no model can work now stands on this card. It is no second piece of news.
    expect(team.notices().map((notice) => notice.key)).toEqual([card!.key]);
  });

  it("is no card when he hides it in Cloudroom, so the news says that no model can work", async () => {
    const team = await teamAtNoon();
    withProviders(team, { codex: "unauthenticated", "claude-code": "ready" }, ["codex"]);
    team.db.upsertProviderHealth({ providerId: "codex", status: "allowed", enabledInCloudroom: false });
    await team.check();
    expect(await signInsOf(team)).toEqual([]);
    expect(team.notices().map(({ kind, key }) => ({ kind, key }))).toEqual([{ kind: "harness", key: null }]);
  });

  it("is no card when he has no list of his own", async () => {
    const team = await teamAtNoon();
    withProviders(team, { codex: "unauthenticated", "claude-code": "ready" }, []);
    team.db.setSmartHarnessPolicy({ autoModelPlanMode: "auto_all", autoModelPlan: [] });
    await team.check();
    expect(await signInsOf(team)).toEqual([]);
  });
});

type Service = { name: string; status: "connected" | "pending" | "error"; lastError?: string };
/** The services of Cloudroom, which refuses what it does not know as the real one does. */
function withServices(team: Pick<Team, "cloudroom">, services: Service[]) {
  const calls: string[] = [];
  const row = (s: Service) => ({ id: `id-${s.name}`, authKind: "oauth", toolCount: 3, url: `https://mcp.${s.name}.example/`, lastError: null, ...s });
  team.cloudroom().stub("cloudroom.connectors", async ({ action, name }: { action: string; name?: string }) => {
    calls.push(action);
    const service = services.find((s) => s.name === name);
    switch (action) {
      case "list":
        return { connectors: services.map(row), catalog: [{ slug: "notion", label: "Notion", description: "", url: "https://mcp.notion.example/", authKind: "oauth" }] };
      case "add":
        if (service) throw new Error(`A connector named ${name} already exists.`);
        services.push({ name: name!, status: "pending" });
        return { connector: row(services.at(-1)!) };
      case "startOAuth":
        if (!service) throw new Error("Connector not found.");
        return { name, authorizeUrl: `https://auth.${name}.example/authorize?state=1` };
      default:
        throw new Error(`Unknown connector action: ${action}`);
    }
  });
  return calls;
}

const askForNotion = (team: Team, taskId: string, more: Partial<Parameters<typeof requestAgentTakeoverHandoff>[2]> = {}) =>
  requestAgentTakeoverHandoff(team.room, team.db, {
    taskId,
    kind: "browser_auth",
    summary: "The Notion connector answers 401: it is not signed in.",
    instructionsForHuman: "سجّل الدخول إلى Notion.",
    askingThreadId: team.db.getTask(taskId)!.activeThreadId,
    ...more,
  });

describe("a connected service that work waits for", () => {
  it("is the card, not the request of the agent, and its work goes on by itself", async () => {
    const team = await teamAtNoon();
    team.db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_gm_atlas" });
    const services: Service[] = [{ name: "notion", status: "pending" }, { name: "linear", status: "pending" }];
    withServices(team, services);
    await team.check();
    expect(await cardsOf(team)).toEqual([]);

    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    const session = await askForNotion(team, task.id);
    await team.check();
    const [card, ...others] = await cardsOf(team);
    expect(others).toEqual([]);
    expect(card).toMatchObject({
      kind: "sign_in",
      key: "sign_in_service:id-notion",
      projectId: "proj_atlas",
      taskId: task.id,
      holds: 1,
      signIn: { kind: "service", ref: "notion", name: "Notion", taskIds: [task.id] },
    });
    expect(team.pushes).toHaveLength(1);
    expect(team.notices()).toHaveLength(1);
    expect(newsOf(team, card!.key)).toHaveLength(1);

    services[0]!.status = "connected";
    const { snapshot } = await team.rpc("checkSignIns");
    expect(ownerQueue(snapshot).waiting).toEqual([]);
    expect(team.db.getTakeoverSession(session.id)!.status).toBe("resumed");
    expect(team.agentsHeard().join("\n")).toContain("Notion");
    expect(team.pushes).toHaveLength(1);
  });

  it.each(["en", "ar"] as const)("is also what an obstacle waits for, and nothing goes on before he is signed in (%s)", async (locale) => {
    const team = await teamAtNoon();
    team.db.setLocale(locale);
    const services: Service[] = [{ name: "notion", status: "pending" }];
    withServices(team, services);
    await team.check();
    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    const esc = await raiseWorkerObstacle(team.room, team.db, {
      taskId: task.id,
      summary: "The notion connector needs a sign-in.",
      details: "",
      source: "worker_help",
    });
    await team.check();
    expect((await cardsOf(team)).map((item) => item.key)).toEqual(["sign_in_service:id-notion"]);
    // The list could not be read: that says nothing about the sign-in.
    team.cloudroom().stub("cloudroom.connectors", async () => {
      throw new Error("offline");
    });
    await team.check(2 * MINUTE);
    expect(await signInsOf(team)).toHaveLength(1);
    expect(team.db.getEscalation(esc.id)!.level).not.toBe("resolved");
    services[0]!.status = "connected";
    withServices(team, services);
    await team.check(2 * MINUTE);
    await settle();
    expect(team.db.getEscalation(esc.id)!.level).toBe("resolved");
    // The board has said it, not he: it allows nothing.
    expect(earlierAnswers(team.db, "proj_atlas")).toEqual([]);
    expect(team.db.getTask(task.id)!.blockedKind).not.toBe("owner_hold");
    expect(await signInsOf(team)).toEqual([]);
  });

  it("leaves a question about the same work open: only his answer settles that", async () => {
    const team = await teamAtNoon();
    const services: Service[] = [{ name: "notion", status: "pending" }];
    withServices(team, services);
    await team.check();
    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    const obstacle = { taskId: task.id, summary: "The notion connector needs a sign-in.", details: "", source: "worker_help" } as const;
    const esc = await raiseWorkerObstacle(team.room, team.db, obstacle);
    const question = { projectId: "proj_atlas", taskId: task.id, prompt: "Which notes do you want?", choices: ["All", "Only this year"] };
    const { id } = team.db.askDecision({ ...question, blocking: true });
    await team.check();
    expect((await cardsOf(team)).map((item) => item.kind).sort()).toEqual(["decision", "sign_in"]);
    services[0]!.status = "connected";
    await team.check(2 * MINUTE);
    expect((await cardsOf(team)).map((item) => item.key)).toEqual([`decision_${id}`]);
    expect(team.db.getEscalation(esc.id)!.level).not.toBe("resolved");
  });

  it("is one that has signed him out, not one that is broken", async () => {
    const team = await teamAtNoon();
    const services: Service[] = [{ name: "notion", status: "error", lastError: "Unexpected token < in JSON at position 0" }];
    withServices(team, services);
    await team.check();
    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    await askForNotion(team, task.id);
    await team.check();
    expect((await cardsOf(team)).map((item) => item.kind)).toEqual(["takeover"]);
    services[0]!.lastError = "HTTP 401: invalid_token";
    await team.check(2 * MINUTE);
    expect((await cardsOf(team)).map((item) => item.kind)).toEqual(["sign_in"]);
  });

  it("is not the card for a page that waits in the agent's own browser", async () => {
    const team = await teamAtNoon();
    withServices(team, [{ name: "notion", status: "pending" }]);
    await team.check();
    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    await askForNotion(team, task.id, { summary: "Sign in to Notion in the open page.", browserTabId: "tab_1" });
    await team.check();
    expect((await cardsOf(team)).map((item) => item.kind)).toEqual(["takeover"]);
  });

  it("is no card in a project that rests, and none for a task that is over", async () => {
    const team = await teamAtNoon();
    withServices(team, [{ name: "notion", status: "pending" }]);
    await team.check();
    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    await askForNotion(team, task.id);
    await team.check();
    expect(await signInsOf(team)).toHaveLength(1);
    team.db.updateProjectProfile({ projectId: "proj_atlas", pausedByOwner: true });
    await team.check();
    expect(await signInsOf(team)).toEqual([]);
    team.db.updateProjectProfile({ projectId: "proj_atlas", pausedByOwner: false });
    await team.check();
    expect(await signInsOf(team)).toHaveLength(1);
    team.db.updateTask(task.id, { stage: "done" }, "owner");
    await team.check();
    expect(await signInsOf(team)).toEqual([]);
  });

  it("gives way to the session that he works in himself, and does not wake its agent", async () => {
    const team = await teamAtNoon();
    const services: Service[] = [{ name: "notion", status: "pending" }];
    withServices(team, services);
    await team.check();
    const task = team.working("proj_atlas", "thr_w1", "Bring the notes");
    const obstacle = { taskId: task.id, summary: "The notion connector needs a sign-in.", details: "", source: "worker_help" } as const;
    const esc = await raiseWorkerObstacle(team.room, team.db, obstacle);
    await team.check();
    expect((await cardsOf(team)).map((item) => item.kind)).toEqual(["sign_in"]);

    const { snapshot } = await team.rpc("takeOverTaskLive", { taskId: task.id });
    expect(ownerQueue(snapshot).waiting.map((item) => item.kind)).toEqual(["takeover"]);
    services[0]!.status = "connected";
    await team.check(2 * MINUTE);
    expect((await cardsOf(team)).map((item) => item.kind)).toEqual(["takeover"]);
    expect(team.db.getEscalation(esc.id)!.level).not.toBe("resolved");
  });

  it.each([
    ["en", /Go on with the work without Notion/],
    ["ar", /أكمل العمل من دون Notion/],
  ] as const)("can be left out: whoever waits for it goes on without it (%s)", async (locale, words) => {
    const team = await teamAtNoon();
    team.db.setLocale(locale);
    withServices(team, [{ name: "notion", status: "pending" }]);
    await team.check();
    const asks = team.working("proj_atlas", "thr_w1", "Bring the notes");
    const session = await askForNotion(team, asks.id);
    const stuck = team.working("proj_atlas", "thr_w2", "Sort the notes");
    const obstacle = { taskId: stuck.id, summary: "The notion connector needs a sign-in.", details: "", source: "worker_help" } as const;
    const esc = await raiseWorkerObstacle(team.room, team.db, obstacle);
    await team.check();
    expect((await cardsOf(team)).map((item) => item.holds)).toEqual([2]);
    const { snapshot } = await team.rpc("goOnWithoutSignIn", { id: "service:id-notion" });
    expect(ownerQueue(snapshot).waiting).toEqual([]);
    expect(team.db.getTakeoverSession(session.id)!.status).toBe("resumed");
    expect(team.db.getEscalation(esc.id)!.level).toBe("resolved");
    expect(earlierAnswers(team.db, "proj_atlas")).toEqual([]);
    // His word was no order to stop.
    expect(team.db.getTask(stuck.id)!.blockedKind).not.toBe("owner_hold");
    expect(team.agentsHeard().filter((text) => words.test(text)).length).toBeGreaterThanOrEqual(2);
  });

  it("gives the address of its sign-in page", async () => {
    const team = await teamAtNoon();
    const calls = withServices(team, [{ name: "notion", status: "pending" }]);
    const known = await connectCatalogOrCustomMcp(team.room, { slugOrName: "notion" });
    expect(known).toMatchObject({ ok: true, authUrl: "https://auth.notion.example/authorize?state=1" });
    expect(calls).not.toContain("add");
    const added = await connectCatalogOrCustomMcp(team.room, { slugOrName: "linear" });
    expect(added).toMatchObject({ ok: true, authUrl: "https://auth.linear.example/authorize?state=1" });
  });
});
