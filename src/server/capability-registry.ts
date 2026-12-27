import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import type {
  CapabilityInventory,
  ExecutionCapabilityPolicy,
  LocalModelEntry,
  McpCatalogEntry,
  McpConnectorSummary,
} from "../shared/ui-model";

const CACHE_TTL_MS = 60_000;
const KNOWN_CLI_PLUGINS = new Set([
  "computer-use",
  "secrets",
  "forage",
  "github",
  "sites",
  "storage",
  "gpu",
  "connect",
  "workflows",
  "automations",
  "swarm",
  "provider-retry",
]);

const KEY_SKILL_NAMES = [
  "browser-harness",
  "computer-use",
  "secrets",
  "room-cli",
  "workflows",
  "automations",
];

const cachedByProject = new Map<string, { inventory: CapabilityInventory; atMs: number }>();

export function resetCapabilityCacheForTest(): void {
  cachedByProject.clear();
}

export function getCachedCapabilities(projectId?: string | null): CapabilityInventory | null {
  const key = projectId ?? "__global__";
  return cachedByProject.get(key)?.inventory ?? cachedByProject.get("__global__")?.inventory ?? null;
}

const SAFE_MCP_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedMcpHost(rawHost: string): boolean {
  const stripped = rawHost.toLowerCase().replace(/^\[|\]$/g, "").trim();
  if (!stripped) return true;
  if (
    stripped === "localhost" ||
    stripped === "metadata.google.internal" ||
    stripped === "metadata.goog" ||
    stripped.endsWith(".internal") ||
    stripped.endsWith(".local") ||
    stripped.endsWith(".localhost")
  ) {
    return true;
  }
  // Block integer, hex, or octal IPv4 obfuscations (e.g. 0xA9FEA9FE, 2852039166).
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(stripped)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(stripped)) {
    return isPrivateOrReservedIpv4(stripped);
  }
  // Block private, loopback, link-local, and IPv4-mapped IPv6 addresses.
  if (stripped.includes(":")) {
    if (
      stripped === "::1" ||
      stripped === "::" ||
      stripped.startsWith("fc") ||
      stripped.startsWith("fd") ||
      stripped.startsWith("fe8") ||
      stripped.startsWith("fe9") ||
      stripped.startsWith("fea") ||
      stripped.startsWith("feb") ||
      stripped.startsWith("::ffff:") ||
      stripped.startsWith("0:0:0:0:0:ffff:")
    ) {
      return true;
    }
  }
  return false;
}

export function isSafeMcpCustomUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (parsed.protocol === "https:") {
      return !isBlockedMcpHost(host);
    }
    if (parsed.protocol === "http:" && (host === "localhost" || host === "127.0.0.1")) {
      const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
      return port >= 1024 && port <= 65535;
    }
    return false;
  } catch {
    return false;
  }
}

function sanitizeAuthUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" ? parsed.toString().slice(0, 1200) : null;
  } catch {
    return null;
  }
}

function detectBrowserHarnessInstalled(): boolean {
  const candidates: string[] = [];
  const dataDir = process.env.ROOM_DATA_DIR?.trim();
  if (dataDir) {
    candidates.push(
      path.join(dataDir, "bin", "browser-harness.cmd"),
      path.join(dataDir, "bin", "browser-harness"),
    );
  }
  const home = os.homedir();
  candidates.push(
    path.join(home, ".gui-cloudroom", "bin", "browser-harness.cmd"),
    path.join(home, ".gui-cloudroom", "bin", "browser-harness"),
  );
  return candidates.some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

function normalizeConnector(raw: unknown): McpConnectorSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 120) : "";
  if (!name) return null;
  return {
    id: (typeof obj.id === "string" && obj.id ? obj.id : `conn_${name}`).slice(0, 160),
    name,
    status: (typeof obj.status === "string" ? obj.status : "unknown").slice(0, 60),
    authKind: (typeof obj.authKind === "string" ? obj.authKind : "none").slice(0, 60),
    toolCount:
      typeof obj.toolCount === "number" && Number.isFinite(obj.toolCount)
        ? Math.max(0, Math.round(obj.toolCount))
        : 0,
    url: typeof obj.url === "string" ? obj.url.slice(0, 600) : null,
    lastError: typeof obj.lastError === "string" ? obj.lastError.slice(0, 320) : null,
  };
}

function normalizeCatalogEntry(raw: unknown): McpCatalogEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const slug = typeof obj.slug === "string" ? obj.slug.trim().slice(0, 120) : "";
  const url = typeof obj.url === "string" ? obj.url.trim().slice(0, 600) : "";
  if (!slug || !url) return null;
  return {
    slug,
    label: (typeof obj.label === "string" && obj.label ? obj.label : slug).slice(0, 160),
    description: typeof obj.description === "string" ? obj.description.slice(0, 240) : "",
    url,
    authKind: (typeof obj.authKind === "string" ? obj.authKind : "oauth").slice(0, 60),
  };
}

/**
 * Discovers live host, built-in browser, browser-harness, Computer Use, MCP Connectors,
 * plugin CLIs, and skills through public Cloudroom SDK surfaces only.
 */
export async function discoverHostCapabilities(
  room: RoomPluginApi,
  opts?: { force?: boolean; projectId?: string | null },
): Promise<CapabilityInventory> {
  const now = Date.now();
  const cacheKey = opts?.projectId ?? "__global__";
  const cached = cachedByProject.get(cacheKey);
  if (!opts?.force && cached && now - cached.atMs < CACHE_TTL_MS) {
    return cached.inventory;
  }

  let hostId: string | null = null;
  let hostName: string | null = null;
  let platform: string | null = null;
  let maxPermissionMode: string | null = null;

  if (typeof room.sdk?.hosts?.list === "function") {
    try {
      const hosts = await room.sdk.hosts.list();
      const arr = Array.isArray(hosts) ? hosts : [];
      const chosen =
        arr.find((h) => (h as { status?: string }).status === "connected") ?? arr[0] ?? null;
      if (chosen && typeof chosen === "object") {
        const h = chosen as Record<string, unknown>;
        hostId = typeof h.id === "string" ? h.id : null;
        hostName = typeof h.name === "string" ? h.name : null;
        platform = typeof h.platform === "string" ? h.platform : null;
        maxPermissionMode =
          typeof h.maxPermissionMode === "string" ? h.maxPermissionMode : null;
      }
    } catch {
      // Optional in minimal test doubles.
    }
  }

  let connectors: McpConnectorSummary[] = [];
  let connectorCatalog: McpCatalogEntry[] = [];
  if (typeof room.sdk?.cloudroom?.connectors === "function") {
    try {
      const res = await room.sdk.cloudroom.connectors({ action: "list" });
      if (res && typeof res === "object") {
        const r = res as Record<string, unknown>;
        if (Array.isArray(r.connectors)) {
          connectors = r.connectors
            .map(normalizeConnector)
            .filter((x): x is McpConnectorSummary => x !== null);
        }
        if (Array.isArray(r.catalog)) {
          connectorCatalog = r.catalog
            .map(normalizeCatalogEntry)
            .filter((x): x is McpCatalogEntry => x !== null);
        }
      }
    } catch {
      // Connectors gateway unavailable or signed out.
    }
  }

  let browserWindowAvailable = false;
  let browserInstanceId: string | null = null;
  let browserGeneration: string | null = null;
  if (
    hostId &&
    typeof room.sdk?.experimental_desktopBrowsers?.listInstances === "function"
  ) {
    try {
      const instRes = await room.sdk.experimental_desktopBrowsers.listInstances({ hostId });
      const first = instRes?.instances?.[0] ?? null;
      if (first) {
        browserWindowAvailable = true;
        browserInstanceId = first.instanceId ?? null;
        browserGeneration = first.generation ?? null;
      }
    } catch {
      // Desktop browser window may be closed/headless.
    }
  }

  let computerUseRunning = false;
  let availablePluginClis: string[] = [];
  if (typeof room.sdk?.plugins?.list === "function") {
    try {
      const pluginRes = await room.sdk.plugins.list();
      const items = Array.isArray(pluginRes)
        ? pluginRes
        : Array.isArray((pluginRes as { plugins?: unknown[] })?.plugins)
          ? (pluginRes as { plugins: unknown[] }).plugins
          : [];
      const found = new Set<string>();
      for (const p of items) {
        if (!p || typeof p !== "object") continue;
        const rec = p as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
        const status = typeof rec.status === "string" ? rec.status : "running";
        const enabled = rec.enabled !== false;
        if (!id || !enabled || status !== "running") continue;
        if (id === "computer-use") computerUseRunning = true;
        if (KNOWN_CLI_PLUGINS.has(id)) found.add(id);
      }
      availablePluginClis = [...found].sort();
    } catch {
      // Ignore unavailable plugin list.
    }
  }

  let computerUseActiveThreadIds: string[] = [];
  if (computerUseRunning && typeof room.sdk?.plugins?.callRpc === "function") {
    try {
      const active = (await room.sdk.plugins.callRpc({
        pluginId: "computer-use",
        method: "getActive",
        outputSchema: z.unknown(),
      })) as Record<string, unknown> | null;
      const list = Array.isArray(active?.threads)
        ? active.threads
        : Array.isArray(active?.active)
          ? active.active
          : Array.isArray(active)
            ? active
            : [];
      const ids = new Set<string>();
      for (const row of list) {
        if (typeof row === "string" && row) {
          ids.add(row);
        } else if (row && typeof row === "object") {
          const tid = (row as { threadId?: unknown }).threadId;
          if (typeof tid === "string" && tid) ids.add(tid);
        }
      }
      computerUseActiveThreadIds = [...ids];
    } catch {
      // Non-fatal: computer-use RPC may differ or reject if worker idle.
    }
  }

  let skillCount = 0;
  let keySkills: string[] = [];
  if (opts?.projectId && typeof room.sdk?.skills?.list === "function") {
    try {
      const skillsRes = await room.sdk.skills.list({
        projectId: opts.projectId,
        environmentId: null,
      });
      const list = Array.isArray(skillsRes)
        ? skillsRes
        : Array.isArray((skillsRes as { skills?: unknown[] })?.skills)
          ? (skillsRes as { skills: unknown[] }).skills
          : [];
      skillCount = list.length;
      const names = new Set<string>();
      for (const sk of list) {
        if (sk && typeof sk === "object") {
          const nm = (sk as { name?: unknown }).name;
          if (typeof nm === "string" && KEY_SKILL_NAMES.includes(nm)) {
            names.add(nm);
          }
        }
      }
      keySkills = [...names];
    } catch {
      // Ignore unavailable skill list.
    }
  }

  let localModels: LocalModelEntry[] = [];
  if (typeof room.sdk?.cloudroom?.localModels === "function") {
    try {
      const lmRes = await room.sdk.cloudroom.localModels();
      const rawModels = Array.isArray(lmRes?.models) ? lmRes.models : [];
      localModels = rawModels
        .slice(0, 24)
        .map((m) => {
          const obj = m as unknown as Record<string, unknown>;
          const id = String(obj.id ?? obj.model ?? "").slice(0, 200);
          if (!id) return null;
          return {
            id,
            label: String(obj.name ?? obj.label ?? id).slice(0, 200),
            engine: String(obj.engine ?? "local").slice(0, 80),
          };
        })
        .filter((x): x is LocalModelEntry => x !== null);
    } catch {
      localModels = [];
    }
  }

  const inventory: CapabilityInventory = {
    hostId,
    hostName,
    platform,
    maxPermissionMode,
    browserWindowAvailable,
    browserInstanceId,
    browserGeneration,
    browserHarnessInstalled: detectBrowserHarnessInstalled(),
    computerUseRunning,
    computerUseActiveThreadIds: computerUseActiveThreadIds.slice(0, 60).map((id) => id.slice(0, 200)),
    connectors: connectors.slice(0, 60),
    connectorCatalog: connectorCatalog.slice(0, 60),
    availablePluginClis,
    skillCount,
    keySkills,
    localModels,
    refreshedAt: now,
  };

  cachedByProject.set(cacheKey, { inventory, atMs: now });
  return inventory;
}

/**
 * Formats a compact, policy-scoped Execution Ladder digest safe for injection into
 * agent system instructions and step prompts.
 */
export function formatCapabilitiesForPrompt(
  inventory: CapabilityInventory | null | undefined,
  policy: ExecutionCapabilityPolicy | null | undefined,
  maxChars = 520,
): string {
  const lines: string[] = [];
  const allowBrowser = policy?.allowBrowserAutomation !== false;
  const allowMcp = policy?.allowMcpConnectors !== false;
  const allowCu = policy?.allowComputerUse !== false;
  const allowTerm = policy?.allowPersistentTerminals !== false;
  const allowCli = policy?.allowExternalPluginsCli !== false;
  const allowTakeover = policy?.allowLiveTakeover !== false;

  const connectedMcp = (inventory?.connectors ?? []).filter(
    (c) => c.status === "connected",
  );
  const ladder: string[] = ["1)Code/CLI"];
  if (allowMcp) {
    ladder.push(
      connectedMcp.length > 0
        ? `2)MCP(${connectedMcp.map((c) => `${c.name}:${c.toolCount}`).join(",")})`
        : "2)MCP(room-cli connectors)",
    );
  }
  if (allowTerm) ladder.push("3)PTY(room-cli terminal)");
  if (allowBrowser) {
    const bBits = [
      inventory?.browserHarnessInstalled ? "browser-harness" : "",
      inventory?.browserWindowAvailable ? "room-cli browser" : "",
    ].filter(Boolean);
    ladder.push(`4)Browser(${bBits.join("+") || "browser-harness"})`);
  }
  if (allowCu && (inventory?.computerUseRunning ?? true)) {
    ladder.push("5)GUI(room-cli computer-use)");
  }
  if (allowCli) {
    const clis = inventory?.availablePluginClis ?? [];
    const pick = ["forage", "github", "secrets", "sites", "storage"].filter(
      (x) => clis.length === 0 || clis.includes(x),
    );
    if (pick.length > 0) ladder.push(`6)CLIs(${pick.join(",")})`);
  }
  if (allowTakeover) {
    ladder.push("7)LiveTakeover(hq_worker_request_help+takeoverKind)");
  }

  lines.push(`Tools Ladder: ${ladder.join(" -> ")}.`);
  if (allowMcp && connectedMcp.length > 0) {
    lines.push("MCP: `room-cli connectors search|describe|call <name> <tool>`.");
  }
  if (allowTerm) {
    lines.push("Servers: use `room-cli terminal create/wait` (never block on dev server).");
  }
  if (allowCu && (inventory?.computerUseRunning ?? true)) {
    lines.push("GUI: `room-cli computer-use call run_steps ... --purpose \"...\"` (background first).");
  }
  if (allowTakeover) {
    lines.push("Walls (login/2FA/CAPTCHA/UAC/payment/secrets): NEVER bypass; call hq_worker_request_help with takeoverKind.");
  }

  const out = lines.join(" ");
  return out.length > maxChars ? `${out.slice(0, maxChars - 3)}...` : out;
}

/**
 * Adds and (when OAuth/pending) initiates sign-in for an official catalog or custom MCP connector.
 */
export async function connectCatalogOrCustomMcp(
  room: RoomPluginApi,
  input: { slugOrName: string; url?: string },
): Promise<{ ok: boolean; authUrl: string | null; message: string; inventory: CapabilityInventory }> {
  const name = input.slugOrName.trim();
  const customUrl = input.url?.trim();
  let authUrl: string | null = null;
  let message = "";

  if (!SAFE_MCP_SLUG_RE.test(name)) {
    const inventory = await discoverHostCapabilities(room, { force: false });
    return {
      ok: false,
      authUrl: null,
      message: "Connector name may only contain letters, digits, dots, underscores, and hyphens (max 64 chars).",
      inventory,
    };
  }

  if (customUrl && !isSafeMcpCustomUrl(customUrl)) {
    const inventory = await discoverHostCapabilities(room, { force: false });
    return {
      ok: false,
      authUrl: null,
      message: "Custom MCP URL must use a public https:// endpoint (or http://localhost:<port >= 1024>) with no credentials.",
      inventory,
    };
  }

  if (typeof room.sdk?.cloudroom?.connectors !== "function") {
    const inventory = await discoverHostCapabilities(room, { force: true });
    return { ok: false, authUrl: null, message: "Connectors gateway unavailable.", inventory };
  }

  try {
    const addRes = (await room.sdk.cloudroom.connectors({
      action: "add",
      name,
      ...(customUrl ? { url: customUrl } : {}),
    })) as Record<string, unknown> | null;
    const status = typeof addRes?.status === "string" ? addRes.status : "";
    const addAuth = sanitizeAuthUrl(addRes?.authUrl);
    if (addAuth) authUrl = addAuth;
    if (status !== "connected" && addRes?.authKind !== "none") {
      try {
        const connRes = (await room.sdk.cloudroom.connectors({
          action: "connect",
          name,
        })) as Record<string, unknown> | null;
        const connAuth = sanitizeAuthUrl(connRes?.authUrl) ?? sanitizeAuthUrl(connRes?.url);
        if (connAuth) authUrl = connAuth;
        message = authUrl
          ? "OAuth sign-in started. Complete sign-in in your browser."
          : `Connector ${name} added.`;
      } catch (err) {
        message = `Connector added; sign-in required: ${String(err).slice(0, 160)}`;
      }
    } else {
      message = `Connector ${name} connected.`;
    }
    const inventory = await discoverHostCapabilities(room, { force: true });
    return { ok: true, authUrl, message, inventory };
  } catch (err) {
    const inventory = await discoverHostCapabilities(room, { force: true });
    return {
      ok: false,
      authUrl: null,
      message: String(err).slice(0, 240),
      inventory,
    };
  }
}

export async function refreshMcpConnector(
  room: RoomPluginApi,
  name: string,
): Promise<{ ok: boolean; inventory: CapabilityInventory }> {
  let ok = false;
  if (typeof room.sdk?.cloudroom?.connectors === "function") {
    try {
      await room.sdk.cloudroom.connectors({ action: "refresh", name: name.trim() });
      ok = true;
    } catch {
      ok = false;
    }
  }
  const inventory = await discoverHostCapabilities(room, { force: true });
  return { ok, inventory };
}
