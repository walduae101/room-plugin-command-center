import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import {
  buildEvidenceMediaResponse,
  buildEvidenceTextResponse,
  isPathWithinPolicy,
  isSafeAbsoluteLocalPath,
  resolveCachedEvidenceFallback,
  scheduleMirrorExternalEvidenceFile,
  type EvidencePathPolicy,
} from "./evidence-media";
import { isSafeProjectSvg, type ProjectIconCache, type ProjectIconAsset } from "./project-icons";

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
};

const MAX_PREVIEW_BYTES = 15 * 1024 * 1024;

export function registerExecutiveCenterHttpRoutes(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  iconCache: ProjectIconCache<ProjectIconAsset>,
  getEvidencePolicy: () => EvidencePathPolicy,
  getEvidenceMediaPolicy?: () => EvidencePathPolicy,
): void {
  if (typeof room.http?.route === "function") {
    room.http.route(
      "GET",
      "/project-icon",
      async (c) => {
        const projectId = c.req.query("projectId")?.trim() ?? "";
        if (!projectId || projectId.length > 160) return new Response(null, { status: 400 });
        if (!db.getProject(projectId)) {
          return new Response(null, {
            status: 404,
            headers: { "Cache-Control": "private, max-age=600" },
          });
        }
        try {
          const icon = await iconCache.get(projectId);
          if (!icon) {
            return new Response(null, {
              status: 404,
              headers: { "Cache-Control": "private, max-age=600" },
            });
          }
          return new Response(icon.bytes, {
            status: 200,
            headers: {
              "Content-Type": icon.mimeType,
              "Content-Security-Policy": "sandbox; default-src 'none'",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "private, max-age=300",
            },
          });
        } catch (err) {
          room.log.debug(`project-icon failed for ${projectId}: ${String(err)}`);
          return new Response(null, {
            status: 404,
            headers: { "Cache-Control": "private, max-age=600" },
          });
        }
      },
      { auth: "local" },
    );

    room.http.route(
      "GET",
      "/evidence-media",
      async (c) =>
        buildEvidenceMediaResponse(
          c.req.raw,
          c.req.query("path"),
          (getEvidenceMediaPolicy ?? getEvidencePolicy)(),
        ),
      { auth: "local" },
    );

    room.http.route(
      "GET",
      "/evidence-text",
      async (c) =>
        buildEvidenceTextResponse(
          c.req.query("path"),
          getEvidencePolicy(),
        ),
      { auth: "local" },
    );

    room.http.route(
      "GET",
      "/preview-image",
      async (c) => {
        const rawPath = c.req.query("path")?.trim() ?? "";
        if (!isSafeAbsoluteLocalPath(rawPath)) {
          return c.json({ ok: false, error: "Valid absolute image path required" }, 400);
        }
        const policy = (getEvidenceMediaPolicy ?? getEvidencePolicy)();
        const normalizedTarget = /^[A-Za-z]:[\\/]/.test(rawPath)
          ? path.win32.normalize(rawPath.replaceAll("/", "\\"))
          : path.normalize(rawPath);
        if (!isPathWithinPolicy(normalizedTarget, policy)) {
          return c.json({ ok: false, error: "Path outside allowed project roots" }, 403);
        }
        let realTarget: string;
        let servedFromCache = false;
        let statInfo: Awaited<ReturnType<typeof fs.stat>>;
        try {
          realTarget = await fs.realpath(normalizedTarget);
          statInfo = await fs.stat(realTarget);
        } catch {
          const fallback = await resolveCachedEvidenceFallback(normalizedTarget, policy);
          if (!fallback) {
            return c.json({ ok: false, error: "Image not found" }, 404);
          }
          realTarget = fallback.real;
          statInfo = fallback.info;
          servedFromCache = true;
        }
        if (!servedFromCache && !isPathWithinPolicy(realTarget, policy)) {
          return c.json({ ok: false, error: "Path outside allowed project roots" }, 403);
        }
        const ext = path.extname(realTarget).toLowerCase();
        const mime = EXT_TO_MIME[ext];
        if (!mime) {
          return c.json({ ok: false, error: "Unsupported image extension" }, 400);
        }
        if (!servedFromCache) {
          scheduleMirrorExternalEvidenceFile(normalizedTarget, policy);
        }
        const etag = `W/"${Number(statInfo.size)}-${Math.trunc(Number(statInfo.mtimeMs))}"`;
        const ifNoneMatch =
          typeof c.req.header === "function"
            ? c.req.header("if-none-match")
            : c.req.raw?.headers?.get("if-none-match");
        if (ifNoneMatch === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              "ETag": etag,
              "Cache-Control": "private, no-cache",
              "X-Content-Type-Options": "nosniff",
              ...(servedFromCache ? { "X-CC-Evidence-Source": "cache" } : {}),
            },
          });
        }
        let bytes: Buffer;
        try {
          const flags =
            fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
          const fh = await fs.open(realTarget, flags);
          try {
            const stat = await fh.stat();
            if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) {
              return c.json({ ok: false, error: "Invalid image file or exceeds 15 MiB" }, 400);
            }
            const buf = Buffer.allocUnsafe(stat.size);
            let offset = 0;
            while (offset < stat.size) {
              const { bytesRead } = await fh.read(buf, offset, stat.size - offset, offset);
              if (bytesRead <= 0) break;
              offset += bytesRead;
            }
            bytes = offset === stat.size ? buf : buf.subarray(0, offset);
          } finally {
            await fh.close();
          }
        } catch {
          return c.json({ ok: false, error: "Image not accessible" }, 404);
        }
        if (ext === ".svg" && !isSafeProjectSvg(bytes)) {
          return c.json({ ok: false, error: "SVG contains disallowed active content" }, 400);
        }
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "Content-Type": mime,
            "ETag": etag,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Cache-Control": "private, no-cache",
            ...(servedFromCache ? { "X-CC-Evidence-Source": "cache" } : {}),
          },
        });
      },
      { auth: "local" },
    );
  }
}
