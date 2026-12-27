import { execFile, type ExecFileException } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { computeProjectProgress, type BoardSnapshot } from "../shared/model";
import type { CommandCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const WIN_CMD_UNSAFE_RE = /[&|<>^%!()"\r\n]/;

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function resolveRoomCli(): string {
  if (process.platform === "win32") {
    return path.join(os.homedir(), ".local", "bin", "room-cli.CMD");
  }
  return "room-cli";
}

export async function getSitesPluginStatus(room: RoomPluginApi): Promise<{
  installed: boolean;
  enabled: boolean;
  status: string;
}> {
  try {
    const raw = await room.sdk.plugins.list();
    const list = Array.isArray(raw)
      ? raw
      : ((raw as { plugins?: Array<{ id: string; enabled?: boolean; status?: string }> }).plugins ?? []);
    const sites = list.find((p) => p.id === "sites");
    if (!sites) return { installed: false, enabled: false, status: "missing" };
    return {
      installed: true,
      enabled: sites.enabled === true,
      status: String(sites.status ?? (sites.enabled ? "running" : "disabled")),
    };
  } catch {
    return { installed: false, enabled: false, status: "unknown" };
  }
}

export async function enableSitesPlugin(room: RoomPluginApi): Promise<{
  ok: boolean;
  enabled: boolean;
  status: string;
}> {
  await room.sdk.plugins.enable({ pluginId: "sites" } as never);
  const st = await getSitesPluginStatus(room);
  return { ok: st.enabled, enabled: st.enabled, status: st.status };
}

/**
 * Generates a self-contained zero-CDN static HTML snapshot of Command Center
 * suitable for hosting on *.cloudroom.page via Cloudroom Sites & files.
 */
export function renderStaticBoardHtml(snapshot: BoardSnapshot): string {
  const ar = snapshot.locale === "ar";
  const visibleProjects = snapshot.projects.filter((p) => !p.hidden);
  const visibleIds = new Set(visibleProjects.map((p) => p.projectId));
  const rows = visibleProjects
    .map((p) => {
      const r = computeProjectProgress(p.projectId, snapshot.tasks, snapshot.subtasks);
      return `<tr><td><strong>${esc(redactSensitiveText(p.name))}</strong></td><td>${esc(redactSensitiveText(p.ultimateGoal || (ar ? "—" : "-")))}</td><td>${r.verifiedPct}% / ${r.activePct}%</td><td>${r.doneTasks}/${r.totalTasks}</td><td>${r.reviewTasks}</td></tr>`;
    })
    .join("");
  const openDecs = snapshot.decisions
    .filter((d) => d.status === "open" && (!d.projectId || visibleIds.has(d.projectId)))
    .map(
      (d) =>
        `<li><strong>${esc(redactSensitiveText(d.prompt))}</strong> <span>(${esc(d.selectionMode)})</span></li>`,
    )
    .join("");
  const seats = snapshot.seats
    .filter((s) => !s.archived)
    .map(
      (s) => {
        const safeColor = SAFE_HEX_COLOR_RE.test(s.color) ? s.color : "#3b82f6";
        return `<div class="seat"><span class="dot" style="background:${safeColor}"></span><strong>${esc(s.name)}</strong><span>${esc(s.role)} (${esc(s.modelMode)})</span></div>`;
      },
    )
    .join("");

  return `<!doctype html>
<html lang="${ar ? "ar-AE-u-nu-latn" : "en"}" dir="${ar ? "rtl" : "ltr"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Command Center</title>
<style>
body{margin:0;padding:24px;background:#181818;color:#f4f4f5;font:14px/1.6 system-ui,-apple-system,"Segoe UI","Noto Sans Arabic",sans-serif;font-variant-numeric:lining-nums tabular-nums}
h1,h2{margin:0 0 16px}section{margin-bottom:24px}
table{width:100%;border-collapse:collapse}th,td{padding:12px;border-bottom:1px solid #2e2e34;text-align:start}
.seats{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}
.seat{display:flex;align-items:center;gap:8px;padding:12px;background:#222224;border:1px solid #2e2e34;border-radius:8px}
.dot{width:10px;height:10px;border-radius:99px;flex-shrink:0}
</style>
</head>
<body>
<h1>${ar ? "مركز القيادة — Command Center" : "Command Center Snapshot"}</h1>
<p>${ar ? "آخر تحديث:" : "Updated:"} ${new Date(snapshot.updatedAt).toISOString().replace("T", " ").slice(0, 16)} UTC</p>
<section><h2>${ar ? `المشاريع (${visibleProjects.length})` : `Projects (${visibleProjects.length})`}</h2>
<table><thead><tr><th>${ar ? "المشروع" : "Project"}</th><th>${ar ? "الهدف النهائي" : "Ultimate Goal"}</th><th>${ar ? "معتمد / جاري" : "Verified / Active"}</th><th>${ar ? "المهام" : "Tasks"}</th><th>${ar ? "مراجعة" : "Review"}</th></tr></thead><tbody>${rows}</tbody></table></section>
<section><h2>${ar ? "فريق الوكلاء" : "Agent Roster"}</h2><div class="seats">${seats}</div></section>
<section><h2>${ar ? "القرارات المفتوحة" : "Open Decisions"}</h2>${openDecs ? `<ul>${openDecs}</ul>` : `<p>${ar ? "لا توجد قرارات مفتوحة." : "No open decisions."}</p>`}</section>
</body></html>`;
}

export function runCliDeploy(
  deployDir: string,
  slug: string,
  isPublic: boolean,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const cli = resolveRoomCli();
  const args = ["deploy", deployDir, "--name", slug, "--json"];
  if (isPublic) args.push("--public");
  return new Promise((resolve) => {
    const cb = (
      err: ExecFileException | null,
      stdout: string | Buffer,
      stderr: string | Buffer,
    ) => {
      const code = err ? Number((err as { code?: unknown }).code ?? 1) : 0;
      resolve({
        stdout: redactSensitiveText(String(stdout ?? "")),
        stderr: redactSensitiveText(String(stderr ?? "")),
        exitCode: Number.isFinite(code) ? code : 1,
      });
    };
    try {
      if (process.platform === "win32") {
        if (WIN_CMD_UNSAFE_RE.test(cli) || WIN_CMD_UNSAFE_RE.test(deployDir)) {
          resolve({
            stdout: "",
            stderr: "Unsafe characters detected in deploy command path.",
            exitCode: 1,
          });
          return;
        }
        execFile(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", cli, ...args],
          { timeout: 60_000, windowsHide: true },
          cb,
        );
      } else {
        execFile(cli, args, { timeout: 60_000, windowsHide: true }, cb);
      }
    } catch (syncErr) {
      resolve({
        stdout: "",
        stderr: redactSensitiveText(String(syncErr)),
        exitCode: 1,
      });
    }
  });
}

export async function publishBoardSite(
  room: RoomPluginApi,
  db: CommandCenterDb,
  options?: { slug?: string; isPublic?: boolean },
): Promise<{
  ok: boolean;
  requiresSitesPlugin?: boolean;
  url?: string;
  slug?: string;
  isPublic?: boolean;
  error?: string;
}> {
  const sites = await getSitesPluginStatus(room);
  if (!sites.enabled) {
    return {
      ok: false,
      requiresSitesPlugin: true,
      error: "Sites & files plugin must be activated before publishing to *.cloudroom.page.",
    };
  }

  const slug = (options?.slug ?? "command-center-hq")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "command-center-hq";
  const isPublic = options?.isPublic === true;

  const exportDir = await mkdtemp(path.join(os.tmpdir(), "cc-site-"));
  let res: { stdout: string; stderr: string; exitCode: number };
  try {
    await mkdir(exportDir, { recursive: true });
    await writeFile(
      path.join(exportDir, "index.html"),
      renderStaticBoardHtml(db.getSnapshot()),
      "utf8",
    );
    res = await runCliDeploy(exportDir, slug, isPublic);
  } finally {
    await rm(exportDir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (res.exitCode !== 0) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || "Deploy failed").slice(0, 280),
    };
  }

  let url = `https://${slug}.cloudroom.page`;
  try {
    const parsed = JSON.parse(res.stdout) as { url?: string; site?: { url?: string } };
    url = parsed.url ?? parsed.site?.url ?? url;
  } catch {
    const match = /https:\/\/[a-z0-9.-]+\.cloudroom\.page[^\s"']*/i.exec(res.stdout);
    if (match) url = match[0];
  }

  db.setPublishedSite({ url, slug, isPublic, publishedAt: Date.now() });
  return { ok: true, url, slug, isPublic };
}
