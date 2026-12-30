// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { L1_MAX_ATTEMPTS, L1_RETRY_BASE_MS } from "../src/server/escalations";
import { byHand, createFakePluginHost } from "./by-hand";

const L1_TAG = "[L1 PROJECT GM OBSTACLE]";
const L2_TAG = "[L2 EXECUTIVE GM ESCALATION]";
const TRANSIENT = "RoomRequestTimeoutError: Cloudroom request timed out after 75 seconds";
const NON_TRANSIENT = "Error: Project GM rejected the message payload";

type Snap = {
  snapshot: {
    tasks: Array<{ id: string }>;
    escalations: Array<{ id: string; level: string; l1Attempts: number; l2Attempts: number }>;
  };
};

describe("T3: transient L1 send failure stays at Project GM", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setup(l1Failures: string[]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-l1retry-"));
    tempDirs.push(dir);
    const sentTexts: string[] = [];
    const failures = [...l1Failures];
    let seq = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [{ id: "sites", enabled: false, status: "disabled" }] },
        projects: {
          list: async () => [
            { id: "proj_alpha", name: "Atlas", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            seq += 1;
            return makeThreadResponse({
              id: `thr_${seq}`,
              projectId: String(args.projectId),
              environmentId: `env_${seq}`,
              title: String(args.title ?? ""),
            });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_alpha",
              archivedAt: null,
              deletedAt: null,
              status: "idle",
            } as never),
          stop: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          send: async (args: { input?: Array<{ text?: string }> }) => {
            const text = (args.input ?? []).map((i) => i.text ?? "").join("\n");
            if (text.includes(L1_TAG) && failures.length > 0) {
              throw new Error(failures.shift()!);
            }
            sentTexts.push(text);
            return { ok: true };
          },
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: { diffFiles: async () => ({ files: [] }) },
      } as never,
    });
    await plugin(bb);

    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "T3 retry probe",
      pipelineTemplateId: "pipe_quick",
    })) as Snap;
    const taskId = created.snapshot.tasks[0]!.id;
    const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "worker", taskId } });
    const cfg = await harness.behavior.resolveAgentConfiguration(ctx);
    const helpTool = cfg.tools.find((t) => t.name === "hq_worker_request_help")!;
    const raise = () =>
      helpTool.execute({ taskId, prompt: "Port 22 closed on target server", choices: ["Wait", "Run local mock"] } as never, ctx as never);
    const escalation = async () =>
      ((await harness.behavior.callRpc("getBoardSnapshot", null)) as Snap).snapshot.escalations[0]!;
    const count = (tag: string) => sentTexts.filter((t) => t.includes(tag)).length;
    return { raise, escalation, count };
  }

  it("retries a transient L1 failure with backoff and does not reach L2", async () => {
    const { raise, escalation, count } = await setup([TRANSIENT]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await raise();

    expect(await escalation()).toMatchObject({ level: "project_gm", l1Attempts: 1, l2Attempts: 0 });
    expect(count(L2_TAG)).toBe(0);

    await vi.advanceTimersByTimeAsync(L1_RETRY_BASE_MS - 1_000);
    expect(count(L1_TAG)).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(count(L1_TAG)).toBe(1));

    expect(await escalation()).toMatchObject({ level: "project_gm", l1Attempts: 2, l2Attempts: 0 });
    expect(count(L2_TAG)).toBe(0);
  });

  it("escalates to L2 only after L1_MAX_ATTEMPTS transient failures", async () => {
    const { raise, escalation, count } = await setup(Array(L1_MAX_ATTEMPTS).fill(TRANSIENT));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await raise();
    expect(await escalation()).toMatchObject({ level: "project_gm", l1Attempts: 1 });
    expect(count(L2_TAG)).toBe(0);

    await vi.advanceTimersByTimeAsync(L1_RETRY_BASE_MS * 2 ** (L1_MAX_ATTEMPTS - 2) + 1_000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect((await escalation()).level).toBe("executive_gm"));

    expect(await escalation()).toMatchObject({ l1Attempts: L1_MAX_ATTEMPTS, l2Attempts: 1 });
    expect(count(L2_TAG)).toBe(1);
    expect(count(L1_TAG)).toBe(0);
  });

  it("escalates a non-transient L1 failure to L2 immediately", async () => {
    const { raise, escalation, count } = await setup([NON_TRANSIENT]);
    await raise();

    expect(await escalation()).toMatchObject({ level: "executive_gm", l1Attempts: 1, l2Attempts: 1 });
    expect(count(L2_TAG)).toBe(1);
  });
});
