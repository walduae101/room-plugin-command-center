import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { normalizeMachineLimit, type MachineLimitStatus } from "../shared/machine-limit";

/**
 * Keeps everything that Cloudroom's agents start on this computer within the share the owner allows.
 *
 * Processor: the agent host (the Cloudroom program that starts Claude, Codex and the others) and every program below
 * it may only run on the upper cores. Windows hands this on to each new program, so more agents never use more.
 * Emulators and build services that go on without their agent are limited as well.
 * The tests of a project that Executive Center starts itself (`limitedStart`) run on the same cores.
 * Cloudroom's window and server stay unlimited.
 * Memory: Windows has no limit that would not crash the tools, so Executive Center starts no new agent while the agents
 * use more than the share. Running agents are never stopped.
 */

const LOOK_EVERY_MS = 100_000;
const LOOK_TIMEOUT_MS = 90_000;
/** An older look says nothing about now. */
const LOOK_VALID_MS = 10 * 60_000;
const MAX_CORES = 64;

export type MachineLook = {
  /** Process ids of the agent host. Empty while Cloudroom is still starting it. */
  hosts: number[];
  programs: number;
  /** Programs whose limit was set now, and those that Windows did not let us change. */
  changed: number;
  failed: number;
  processorPercent: number;
  memoryPercent: number;
};

/** How many of the cores a share is, at least one. */
export function coresForLimit(percent: number, totalCores: number): number {
  return Math.min(totalCores, Math.max(1, Math.floor((totalCores * percent) / 100)));
}

/** The upper cores as the bit mask Windows expects. As text, because 64 cores do not fit into a number. */
export function coreMask(percent: number, totalCores: number): string {
  const use = BigInt(coresForLimit(percent, totalCores));
  const total = BigInt(totalCores);
  return (((1n << use) - 1n) << (total - use)).toString();
}

const NATIVE = String.raw`
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text.RegularExpressions;
public class Row { public uint Pid, Parent; public string Exe; public long Start, Cpu, Bytes; public ulong Mask; public bool Open; }
public static class Tree {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Entry { public uint Size, Usage, Pid; public IntPtr Heap; public uint Module, Threads, Parent; public int Priority; public uint Flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe; }
  [StructLayout(LayoutKind.Sequential)] struct Memory { public uint Size, Faults; public UIntPtr PeakSet, Set, A, B, C, D, Paged, PeakPaged, Private; }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref Entry e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref Entry e);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long start, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool GetProcessAffinityMask(IntPtr h, out UIntPtr process, out UIntPtr system);
  [DllImport("kernel32.dll")] static extern bool SetProcessAffinityMask(IntPtr h, UIntPtr mask);
  [DllImport("psapi.dll")] static extern bool GetProcessMemoryInfo(IntPtr h, out Memory m, uint size);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int kind, IntPtr data, int size, out int used);
  public static Dictionary<uint, Row> All() {
    var rows = new Dictionary<uint, Row>(); var snap = CreateToolhelp32Snapshot(2, 0); var e = new Entry(); e.Size = (uint)Marshal.SizeOf(typeof(Entry));
    if (Process32FirstW(snap, ref e)) do {
      var r = new Row { Pid = e.Pid, Parent = e.Parent, Exe = e.Exe }; var h = OpenProcess(0x1000, false, e.Pid);
      if (h != IntPtr.Zero) {
        long s, x, k, u; if (GetProcessTimes(h, out s, out x, out k, out u)) { r.Start = s; r.Cpu = k + u; r.Open = true; }
        UIntPtr p, y; if (GetProcessAffinityMask(h, out p, out y)) r.Mask = (ulong)p;
        Memory m; if (GetProcessMemoryInfo(h, out m, (uint)Marshal.SizeOf(typeof(Memory)))) r.Bytes = (long)m.Private;
        CloseHandle(h);
      }
      rows[e.Pid] = r;
    } while (Process32NextW(snap, ref e));
    CloseHandle(snap); return rows;
  }
  static string Line(uint pid) {
    var h = OpenProcess(0x1000, false, pid); if (h == IntPtr.Zero) return ""; var data = Marshal.AllocHGlobal(66000);
    try { int used; if (NtQueryInformationProcess(h, 60, data, 66000, out used) != 0) return ""; return Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, IntPtr.Size), (ushort)Marshal.ReadInt16(data) / 2); }
    finally { Marshal.FreeHGlobal(data); CloseHandle(h); }
  }
  // The agent host is a program like the server itself, started from the folder host-daemon by the same launcher.
  // Its short-lived helpers have the same path. Where no such sibling exists, the topmost program with that path counts.
  public static List<uint> Hosts(Dictionary<uint, Row> rows, uint server) {
    var found = new List<uint>(); if (!rows.ContainsKey(server)) return found; var match = new HashSet<uint>();
    foreach (var r in rows.Values) if (r.Exe == rows[server].Exe && r.Pid != server && Line(r.Pid).Replace('\\', '/').Contains("/host-daemon/dist/")) match.Add(r.Pid);
    foreach (var pid in match) if (rows[pid].Parent == rows[server].Parent) found.Add(pid);
    if (found.Count > 0) return found;
    foreach (var pid in match) { var up = rows[pid]; var top = true; for (int i = 0; i < 64 && rows.ContainsKey(up.Parent) && rows[up.Parent].Start <= up.Start; i++) { up = rows[up.Parent]; if (match.Contains(up.Pid)) { top = false; break; } } if (top) found.Add(pid); }
    return found;
  }
  // A child only counts when it started after its parent: Windows gives the number of an ended program to a new one.
  public static List<Row> Below(Dictionary<uint, Row> rows, List<uint> roots) {
    var kids = new Dictionary<uint, List<Row>>(); foreach (var r in rows.Values) { List<Row> l; if (!kids.TryGetValue(r.Parent, out l)) kids[r.Parent] = l = new List<Row>(); l.Add(r); }
    var found = new List<Row>(); var todo = new Stack<Row>(); var seen = new HashSet<uint>(); foreach (var pid in roots) if (rows.ContainsKey(pid) && seen.Add(pid)) todo.Push(rows[pid]);
    while (todo.Count > 0) { var r = todo.Pop(); found.Add(r); List<Row> l; if (kids.TryGetValue(r.Pid, out l)) foreach (var c in l) if (c.Start >= r.Start && seen.Add(c.Pid)) todo.Push(c); }
    return found;
  }
  // An emulator or a build service goes on after the program that started it has ended, so no chain leads to it.
  public static List<uint> Detached(Dictionary<uint, Row> rows, string names) {
    var found = new List<uint>(); var match = new Regex(names, RegexOptions.IgnoreCase);
    foreach (var r in rows.Values) { Row up; if (r.Open && !(rows.TryGetValue(r.Parent, out up) && up.Start <= r.Start) && match.IsMatch(r.Exe + " " + Line(r.Pid))) found.Add(r.Pid); }
    return found;
  }
  public static bool Limit(uint pid, ulong mask) { var h = OpenProcess(0x1200, false, pid); if (h == IntPtr.Zero) return false; try { return SetProcessAffinityMask(h, (UIntPtr)mask); } finally { CloseHandle(h); } }
}`;

/** Programs of developers that outlive the agent that started them, by their name and what they were started with. */
const DETACHED = String.raw`^(qemu-system-|emulator|dart\.exe |java\.exe .*(gradle|kotlin))`;

/** One look: limits every program of the agents that is not limited yet, then measures what they use for 2 seconds. */
export function lookScript(serverPid: number, mask: string, detached = DETACHED): string {
  return `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${NATIVE.trim()}
'@
$rows = [Tree]::All(); $roots = [Tree]::Hosts($rows, ${Math.trunc(serverPid)}); $changed = 0; $failed = 0; $cpu = 0L; $bytes = 0L; $programs = 0
if ($roots.Count) {
  $loose = [Tree]::Detached($rows, '${detached}'); $all = New-Object 'System.Collections.Generic.List[uint32]'; $all.AddRange($roots); $all.AddRange($loose)
  foreach ($pass in 1, 2) { $failed = 0; foreach ($r in [Tree]::Below([Tree]::All(), $all)) { if ($r.Open -and $r.Mask -ne ${mask}) { if ([Tree]::Limit($r.Pid, ${mask})) { $changed++ } else { $failed++ } } } }
  $a = [Tree]::All(); $t = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep -Seconds 2; $b = [Tree]::All(); $seconds = $t.Elapsed.TotalSeconds
  foreach ($r in [Tree]::Below($b, $all)) { $old = 0L; if ($a.ContainsKey($r.Pid) -and $a[$r.Pid].Start -eq $r.Start) { $old = $a[$r.Pid].Cpu }; $cpu += $r.Cpu - $old; $programs++ }
  # What outlives its agent does not count as memory: new agents would wait for it for ever.
  foreach ($r in [Tree]::Below($b, $roots)) { $bytes += $r.Bytes }
  $cpu = $cpu / 1e7 / $seconds
}
[pscustomobject]@{ hosts = @($roots); programs = $programs; changed = $changed; failed = $failed; cpuSeconds = [double]$cpu; bytes = $bytes } | ConvertTo-Json -Compress`;
}

export function readLook(output: string, totalCores: number, totalBytes: number): MachineLook {
  const raw = JSON.parse(output.slice(output.indexOf("{"))) as Record<string, unknown>;
  const count = (key: string) => {
    const value = Number(raw[key]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`The answer has no ${key}`);
    return value;
  };
  if (!Array.isArray(raw.hosts)) throw new Error("The answer has no hosts");
  return {
    hosts: raw.hosts.map(Number),
    programs: count("programs"),
    changed: count("changed"),
    failed: count("failed"),
    processorPercent: Math.min(100, Math.round((100 * count("cpuSeconds")) / totalCores)),
    memoryPercent: Math.min(100, Math.round((100 * count("bytes")) / totalBytes)),
  };
}

function lookOnWindows(percent: number): Promise<MachineLook> {
  const totalCores = os.cpus().length;
  const program = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    execFile(
      program,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", lookScript(process.pid, coreMask(percent, totalCores))],
      { timeout: LOOK_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error((stderr || error.message).trim().slice(0, 300)));
        try {
          resolve(readLook(stdout, totalCores, os.totalmem()));
        } catch (problem) {
          reject(problem instanceof Error ? problem : new Error(String(problem)));
        }
      },
    );
  });
}

/** Only the real Cloudroom server has an agent host beside it: not a test run and not a preview. */
function runsInsideCloudroom(): boolean {
  return /[\\/]server[\\/]dist[\\/]index\.[cm]?js$/.test(process.argv[1] ?? "");
}

let holding = false;
let filling = false;
/** The cores of the agents as `start /affinity` takes them. Null where nothing is limited. */
let agentCores: string | null = null;

/**
 * How Windows starts a command so that it and everything below it runs on the cores of the agents. Null without a
 * limit. `words` must not hold anything that means something to cmd.exe, a quotation mark included.
 */
export function limitedStart(words: readonly string[]): { file: string; args: string[] } | null {
  if (!agentCores) return null;
  const shell = process.env.ComSpec || "cmd.exe";
  // `exit` hands on how the command ended: 9009 for a missing tool, for which `start` alone would open a window.
  const line = `start "" /b /wait /affinity ${agentCores} "${shell}" /d /s /c "${words.join(" ")} & exit" & exit`;
  return { file: shell, args: ["/d", "/s", "/c", `"${line}"`] };
}

/** True while the agents use more memory than the owner allows: work that is not started yet waits. */
export function newAgentsMustWait(): boolean {
  return holding;
}

/** True once the agents use half of the memory the owner allows: time to end the sessions of resting agents. */
export function agentsFillMemory(): boolean {
  return filling;
}

export type MachineLimiterOptions = {
  readPercent: () => number;
  log: { info: (text: string) => void; warn: (text: string) => void };
  look?: (percent: number) => Promise<MachineLook>;
  supported?: boolean;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
};

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class MachineLimiter {
  readonly #options: Required<MachineLimiterOptions>;
  #last: (MachineLook & { at: number; percent: number }) | null = null;
  #failed = false;
  #running: Promise<void> | null = null;
  #disposed = false;

  constructor(options: MachineLimiterOptions) {
    this.#options = {
      look: lookOnWindows,
      supported: process.platform === "win32" && os.cpus().length <= MAX_CORES && runsInsideCloudroom(),
      isAlive: processIsAlive,
      now: Date.now,
      ...options,
    };
  }

  status(): MachineLimitStatus {
    const percent = normalizeMachineLimit(this.#options.readPercent());
    const totalCores = os.cpus().length;
    const fresh = this.#last && this.#options.now() - this.#last.at < LOOK_VALID_MS ? this.#last : null;
    return {
      percent,
      supported: this.#options.supported,
      cores: coresForLimit(percent, totalCores),
      totalCores,
      processorPercent: fresh?.hosts.length ? fresh.processorPercent : null,
      memoryPercent: fresh?.hosts.length ? fresh.memoryPercent : null,
      holding,
      failed: this.#failed,
    };
  }

  /** Called every minute. Looks again when the last look is old, the agent host was started anew or the owner chose another share. */
  async check(): Promise<void> {
    if (!this.#options.supported || this.#disposed) return;
    const percent = normalizeMachineLimit(this.#options.readPercent());
    agentCores = percent === 100 ? null : BigInt(coreMask(percent, os.cpus().length)).toString(16);
    if (this.#running) return this.#running;
    const last = this.#last;
    // Without a limit there is nothing to do, once an earlier limit is taken back.
    if (percent === 100 && (!last || last.percent === 100)) return;
    if (
      last &&
      last.percent === percent &&
      last.hosts.length > 0 &&
      last.hosts.every((pid) => this.#options.isAlive(pid)) &&
      this.#options.now() - last.at < LOOK_EVERY_MS
    ) {
      return;
    }
    this.#running = this.#look(percent).finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #look(percent: number): Promise<void> {
    try {
      const look = await this.#options.look(percent);
      if (this.#disposed) return;
      const known = this.#last?.hosts.join() === look.hosts.join() && this.#last.percent === percent;
      this.#last = { ...look, at: this.#options.now(), percent };
      this.#failed = look.failed > 0;
      if (look.hosts.length > 0 && !known) {
        const total = os.cpus().length;
        this.#options.log.info(
          `Agents may use ${coresForLimit(percent, total)} of ${total} cores (${look.programs} programs, ${look.failed} could not be limited).`,
        );
      }
      this.#hold(percent < 100 && look.hosts.length > 0 && look.memoryPercent >= percent, look.memoryPercent, percent);
    } catch (error) {
      if (this.#disposed) return;
      if (!this.#failed) this.#options.log.warn(`The limit for agents could not be checked: ${String(error)}`);
      this.#failed = true;
      // Without a recent look nobody's work is held back.
      if (!this.#last || this.#options.now() - this.#last.at >= LOOK_VALID_MS) this.#hold(false, 0, percent);
    }
  }

  #hold(next: boolean, memoryPercent: number, percent: number): void {
    if (next !== holding) {
      this.#options.log.info(
        next
          ? `New agents wait: agents use ${memoryPercent}% of the memory, the limit is ${percent}%.`
          : "New agents may start again: the memory is below the limit.",
      );
    }
    holding = next;
    filling = percent < 100 && memoryPercent >= percent / 2;
  }

  dispose(): void {
    this.#disposed = true;
    agentCores = null;
    holding = false;
    filling = false;
  }
}
