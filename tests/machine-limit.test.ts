import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import plugin from "../server";
import {
  MachineLimiter,
  coreMask,
  coresForLimit,
  limitedStart,
  lookScript,
  newAgentsMustWait,
  readLook,
  type MachineLook,
} from "../src/server/machine-limit";
import { runProjectVerificationHarness } from "../src/server/verification-harness";
import { DEFAULT_MACHINE_LIMIT, normalizeMachineLimit } from "../src/shared/machine-limit";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

const calm: MachineLook = { hosts: [500], programs: 300, changed: 0, failed: 0, processorPercent: 30, memoryPercent: 40 };

function setup(first: Partial<MachineLook> = {}) {
  const state = { percent: 50, now: 1_000_000, alive: true, look: { ...calm, ...first } as MachineLook | Error };
  const looks: number[] = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const limiter = new MachineLimiter({
    readPercent: () => state.percent,
    log,
    supported: true,
    isAlive: () => state.alive,
    now: () => state.now,
    look: async (percent) => {
      looks.push(percent);
      if (state.look instanceof Error) throw state.look;
      return state.look;
    },
  });
  open.push(limiter);
  return { state, looks, log, limiter };
}

const open: MachineLimiter[] = [];
afterEach(() => {
  for (const limiter of open.splice(0)) limiter.dispose();
});

describe("the share of the computer that agents may use", () => {
  it("is half of the computer unless the owner chooses another share", () => {
    expect(DEFAULT_MACHINE_LIMIT).toBe(50);
    expect(normalizeMachineLimit(undefined)).toBe(50);
    expect(normalizeMachineLimit("75")).toBe(75);
    expect(normalizeMachineLimit("40")).toBe(50);
    expect(normalizeMachineLimit("")).toBe(50);
  });

  it("is made of the upper cores, never less than one, on up to 64 cores", () => {
    expect(coresForLimit(50, 16)).toBe(8);
    expect(coreMask(50, 16)).toBe(String(0b1111111100000000));
    expect(coreMask(25, 4)).toBe(String(0b1000));
    expect(coreMask(25, 2)).toBe(String(0b10));
    expect(coreMask(100, 16)).toBe("65535");
    expect(coreMask(100, 64)).toBe("18446744073709551615");
    expect(coreMask(50, 64)).toBe("18446744069414584320");
  });

  it("is measured against the whole computer", () => {
    const answer = `{"hosts":[7],"programs":3,"changed":1,"failed":0,"cpuSeconds":4.0,"bytes":${8 * 2 ** 30}}`;
    expect(readLook(answer, 16, 64 * 2 ** 30)).toEqual({
      hosts: [7],
      programs: 3,
      changed: 1,
      failed: 0,
      processorPercent: 25,
      memoryPercent: 13,
    });
    expect(() => readLook('{"hosts":[7]}', 16, 1)).toThrow(/programs/);
  });
});

describe("the limiter", () => {
  it("looks again only when the look is old, the agent host was started anew, or the owner changed the share", async () => {
    const { state, looks, limiter } = setup();
    await limiter.check();
    state.now += 60_000;
    await limiter.check();
    expect(looks).toEqual([50]);

    state.now += 60_000;
    await limiter.check();
    expect(looks).toEqual([50, 50]);

    state.alive = false;
    state.look = { ...calm, hosts: [900] };
    await limiter.check();
    expect(looks).toHaveLength(3);

    state.alive = true;
    state.percent = 25;
    await limiter.check();
    expect(looks).toEqual([50, 50, 50, 25]);
  });

  it("tries again at the next round while Cloudroom has not started its agent host", async () => {
    const { state, looks, limiter } = setup({ hosts: [], programs: 0, processorPercent: 0, memoryPercent: 0 });
    await limiter.check();
    expect(limiter.status()).toMatchObject({ processorPercent: null, memoryPercent: null, failed: false });
    state.look = calm;
    await limiter.check();
    expect(looks).toHaveLength(2);
    expect(limiter.status()).toMatchObject({ processorPercent: 30, memoryPercent: 40 });
  });

  it("gives all cores back once when the owner removes the limit, and then leaves the computer alone", async () => {
    const { state, looks, limiter } = setup({ memoryPercent: 60 });
    await limiter.check();
    expect(newAgentsMustWait()).toBe(true);
    state.percent = 100;
    await limiter.check();
    expect(newAgentsMustWait()).toBe(false);
    state.now += 60 * 60_000;
    await limiter.check();
    expect(looks).toEqual([50, 100]);
  });

  it("lets new agents wait while the running ones use the allowed memory, and says so once", async () => {
    const { state, log, limiter } = setup({ memoryPercent: 50 });
    await limiter.check();
    expect(newAgentsMustWait()).toBe(true);
    expect(limiter.status().holding).toBe(true);
    state.now += 120_000;
    await limiter.check();
    expect(log.info.mock.calls.filter(([text]) => /New agents wait/.test(String(text)))).toHaveLength(1);

    state.look = { ...calm, memoryPercent: 49 };
    state.now += 120_000;
    await limiter.check();
    expect(newAgentsMustWait()).toBe(false);
  });

  it("does not hold work back for long when the computer cannot be looked at, and warns once", async () => {
    const { state, log, limiter } = setup({ memoryPercent: 80 });
    await limiter.check();
    state.look = new Error("PowerShell did not answer");
    state.now += 120_000;
    await limiter.check();
    expect(newAgentsMustWait()).toBe(true);
    expect(limiter.status().failed).toBe(true);
    state.now += 9 * 60_000;
    await limiter.check();
    expect(newAgentsMustWait()).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("does nothing where it is not supported, and nothing after the plugin was stopped", async () => {
    const look = vi.fn(async () => calm);
    const other = new MachineLimiter({ readPercent: () => 50, log: console, supported: false, look });
    await other.check();
    expect(other.status()).toMatchObject({ supported: false, processorPercent: null });

    const { looks, limiter } = setup({ memoryPercent: 90 });
    await limiter.check();
    limiter.dispose();
    expect(newAgentsMustWait()).toBe(false);
    await limiter.check();
    expect(looks).toHaveLength(1);
    expect(look).not.toHaveBeenCalled();
  });

  it("is off in a test run, which has no agent host beside it", () => {
    expect(new MachineLimiter({ readPercent: () => 50, log: console }).status().supported).toBe(false);
  });
});

describe("the limit in Executive Center", () => {
  async function board() {
    let threads = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      sdk: {
        projects: { list: async () => [{ id: "proj_alpha", name: "Alpha", kind: "standard" }] },
        threads: {
          spawn: async (args: { projectId?: string }) =>
            makeThreadResponse({ id: `thr_limit${++threads}`, projectId: args.projectId ?? "proj_alpha", status: "active" }),
        },
      },
    });
    await plugin(bb);
    const call = harness.behavior.callRpc as (name: string, input: unknown) => Promise<any>;
    await call("syncCloudroomProjects", null);
    await call("setLocale", { locale: "ar" });
    await call("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    await letCount(harness);
    return { harness, call };
  }

  it("is 50% at first, keeps the owner's choice, and accepts only the offered shares", async () => {
    const { call } = await board();
    expect((await call("getMachineLimit", {})).limit).toMatchObject({ percent: 50, holding: false, failed: false });
    expect((await call("setMachineLimit", { percent: 75 })).limit.percent).toBe(75);
    expect((await call("getMachineLimit", {})).limit.percent).toBe(75);
    await expect(call("setMachineLimit", { percent: 60 })).rejects.toThrow();
    await expect(call("setMachineLimit", { percent: 0 })).rejects.toThrow();
  });

  it("starts no work while the agents use the allowed memory, tells the owner why, and starts it afterwards", async () => {
    const { harness, call } = await board();
    const { state, limiter } = setup({ memoryPercent: 55 });
    await limiter.check();
    const stageOf = async () => {
      const { snapshot } = await byHand(harness).createTask({ projectId: "proj_alpha", title: "ترتيب صفحة المساعدة", useSwarm: true });
      await new Promise((done) => setTimeout(done, 50));
      const id = snapshot.tasks.find((task) => task.title.includes("المساعدة"))!.id;
      return { id, now: async () => (await call("getBoardSnapshot", null)).snapshot.tasks.find((task: { id: string }) => task.id === id) };
    };
    const task = await stageOf();
    expect((await task.now()).stage).toBe("backlog");
    expect((await task.now()).startWait).toMatchObject({ code: "no_slot", ar: expect.stringContaining("بانتظار الذاكرة") });
    // The owner's own start waits, too, and says why on the task.
    await call("dispatchTask", { taskId: task.id });
    expect(await task.now()).toMatchObject({ stage: "backlog", startWait: { asked: true, ar: expect.stringContaining("بانتظار الذاكرة") } });

    state.look = calm;
    state.now += 120_000;
    await limiter.check();
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect((await task.now()).stage).toBe("doing");
  });
});

describe.runIf(process.platform === "win32" && os.cpus().length > 1)("on a real Windows computer", () => {
  it("limits the agent host, its programs and those they start later, and gives the cores back", { timeout: 170_000 }, async () => {
    // The test can itself inherit a limit. Use only the cores available to the fixture
    // and restore exactly that set, even if the allowed cores are not contiguous.
    const inherited = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command", "(Get-Process -Id $PID).ProcessorAffinity.ToInt64()",
    ], { encoding: "utf8", windowsHide: true });
    expect(inherited.status).toBe(0);
    const allowed = BigInt.asUintN(64, BigInt(inherited.stdout.trim())).toString(2);
    const total = os.availableParallelism();
    expect(allowed.replaceAll("0", "")).toHaveLength(total);

    const folder = mkdtempSync(path.join(os.tmpdir(), "cc-limit-"));
    const host = path.join(folder, "host-daemon", "dist", "daemon.mjs");
    mkdirSync(path.dirname(host), { recursive: true });
    // Every line that comes in starts a new program, which tells how many cores it sees.
    writeFileSync(
      host,
      `import { spawnSync } from "node:child_process"; import { createInterface } from "node:readline";
console.log("ready");
for await (const line of createInterface({ input: process.stdin })) console.log(line + " " + spawnSync(process.execPath, ["-p", "require('os').availableParallelism()"], { encoding: "utf8" }).stdout.trim());`,
    );
    // As in Cloudroom: one launcher starts the server and the agent host. Another program from the same folder is not the host.
    const launcher = path.join(folder, "launcher.mjs");
    writeFileSync(
      launcher,
      `import { spawn, spawnSync } from "node:child_process";
const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
const host = spawn(process.execPath, [${JSON.stringify(host)}], { stdio: "inherit" });
console.log("server " + server.pid + " host " + host.pid + ".");`,
    );
    // An emulator that goes on after the program that started it. The test looks for this name only.
    const emulator = path.join(folder, "cc-limit-emulator.exe");
    copyFileSync(process.execPath, emulator);
    const loosePid = Number(
      spawnSync(process.execPath, [
        "-e", `const p = require("child_process").spawn(${JSON.stringify(emulator)}, ["-e", "setTimeout(() => {}, 160000)"], { detached: true, stdio: "ignore" }); p.unref(); console.log(p.pid)`,
      ], { encoding: "utf8" }).stdout,
    );
    const coresOf = (pid: number) => {
      const { stdout } = spawnSync("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).ProcessorAffinity.ToInt64()`,
      ], { encoding: "utf8", windowsHide: true });
      return BigInt.asUintN(64, BigInt(stdout.trim())).toString(2).replaceAll("0", "").length;
    };
    const child = spawn(process.execPath, [launcher], { stdio: "pipe" });
    const other = spawn(process.execPath, [host], { stdio: ["pipe", "ignore", "ignore"] });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (said += String(data)));
    child.on("exit", (code) => (said += `exit ${code}`));
    const answer = async (text: RegExp) => {
      await vi.waitFor(() => expect(said).toMatch(text), { timeout: 60_000, interval: 50 });
      return Number(text.exec(said)?.[1]);
    };
    let serverPid = 0;
    const look = async (percent: number) => {
      const bits = BigInt(coreMask(percent, total)).toString(2);
      let index = 0;
      const mask = BigInt("0b" + allowed.replace(/1/g, () => bits[index++]!)).toString();
      const tool = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", lookScript(serverPid, mask, "^cc-limit-emulator")],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      let out = "";
      tool.stdout.on("data", (data) => (out += String(data)));
      tool.stderr.on("data", (data) => (out += String(data)));
      await new Promise((done) => tool.on("close", done));
      return readLook(out, total, os.totalmem());
    };
    try {
      await answer(/ready/);
      serverPid = await answer(/server (\d+)/);
      const hostPid = await answer(/host (\d+)\./);
      const limited = await look(50);
      expect(limited.hosts).toEqual([hostPid]);
      expect(limited.failed).toBe(0);
      expect(limited.changed).toBeGreaterThan(0);
      child.stdin.write("limited\n");
      expect(await answer(/limited (\d+)/)).toBe(coresForLimit(50, total));
      expect(coresOf(loosePid)).toBe(coresForLimit(50, total));

      const free = await look(100);
      expect(free.hosts).toEqual([hostPid]);
      expect(free.failed).toBe(0);
      expect(free.changed).toBeGreaterThan(0);
      child.stdin.write("free\n");
      expect(await answer(/free (\d+)/)).toBe(total);
      expect(coresOf(loosePid)).toBe(total);
    } finally {
      for (const pid of [child.pid, other.pid, loosePid]) spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe.skipIf(process.platform !== "win32")("the tests of a project that Executive Center starts itself", () => {
  let folder = "";
  const script = (code: string) => {
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    writeFileSync(path.join(folder, "check.cjs"), code);
  };
  const cores = 'console.log("cores " + require("os").availableParallelism());';
  /** Windows gives a program only cores that its starter may use. Cloudroom's server may use all, a test run perhaps not. */
  const mayUse = (mask?: string) => {
    const me = `(Get-Process -Id ${process.pid}).ProcessorAffinity`;
    const command = mask ? `${me} = [IntPtr][int64]${mask}` : `${me}.ToInt64()`;
    return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" }).stdout.trim();
  };

  beforeEach(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), "cc-limited checks! "));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  it("run on the cores of the agents, and every ending arrives", async () => {
    const { state, limiter } = setup();
    state.percent = 25;
    await limiter.check();
    const before = mayUse();
    onTestFinished(() => void mayUse(before));
    mayUse(coreMask(100, os.cpus().length));
    script(`${cores} process.exit(3);`);

    const failed = await runProjectVerificationHarness(folder, ["npm test -- --only=a,b"]);
    expect(failed).toMatchObject({ ran: true, passed: false });
    expect(failed.results[0]?.exitCode).toBe(3);
    expect(failed.failureOutput).toContain(`cores ${coresForLimit(25, os.cpus().length)}`);

    script(cores);
    expect(await runProjectVerificationHarness(folder, ["npm test"])).toMatchObject({ ran: true, passed: true });

    // Not installed on the computer: no verdict, and no window that waits for an answer.
    vi.stubEnv("PATH", path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"));
    const missing = await runProjectVerificationHarness(folder, ["mvn test"]).finally(() => vi.unstubAllEnvs());
    expect(missing).toMatchObject({ ran: false, passed: false });
  }, 180_000);

  it("run without a limit once the owner allows the whole computer", async () => {
    const { state, limiter } = setup();
    await limiter.check();
    expect(limitedStart(["npm.cmd", "test"])?.args.join(" ")).toContain("/affinity");
    state.percent = 100;
    await limiter.check();
    expect(limitedStart(["npm.cmd", "test"])).toBeNull();
    state.percent = 50;
    await limiter.check();
    limiter.dispose();
    expect(limitedStart(["npm.cmd", "test"])).toBeNull();
  });

  it("end with everything they started when they are stopped", async () => {
    const { limiter } = setup();
    await limiter.check();
    script('require("fs").writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);');
    const stop = new AbortController();
    const run = runProjectVerificationHarness(folder, ["npm test"], { signal: stop.signal });
    const pid = await vi.waitFor(() => Number(readFileSync(path.join(folder, "pid.txt"), "utf8")) || Promise.reject(), {
      timeout: 60_000,
      interval: 100,
    });
    stop.abort();
    expect(await run).toMatchObject({ ran: false, passed: false });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 15_000, interval: 100 });
  }, 180_000);
});
