import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractAttachmentsFromText,
  extractHighlightsAndCaveats,
} from "../src/server/evidence-extractor";
import {
  buildEvidenceMediaResponse,
  buildEvidenceTextResponse,
  isPathWithinPolicy,
  isSafeAbsoluteLocalPath,
  isSafeExternalWorkerArtifactPath,
  isSensitiveLocalFile,
  mirrorExternalEvidenceFile,
  openOrRevealLocalAsset,
  parseByteRangeHeader,
  resolveAndPreviewChatFile,
} from "../src/server/evidence-media";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-ev-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("evidence-extractor", () => {
  it("extracts angle-bracketed links, relative reports, images, videos, and APKs", () => {
    const root = makeTmpDir();
    const opsDir = path.join(root, ".gm", "ops", "M8-android");
    fs.mkdirSync(path.join(opsDir, "android-release"), { recursive: true });
    const apkPath = path.join(opsDir, "android-release", "app-release.apk");
    const reportPath = path.join(opsDir, "REPORT.md");
    const imgPath = path.join(opsDir, "home.png");
    const vidPath = path.join(opsDir, "demo.mp4");
    fs.writeFileSync(apkPath, Buffer.alloc(2048, 7));
    fs.writeFileSync(reportPath, "# Report\nOK");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(vidPath, Buffer.from("0123456789abcdef"));

    const text = [
      `[تحميل APK إصدار 2.0.6](<${apkPath.replaceAll("\\", "/")}>) · [تقرير التحقق](<${reportPath.replaceAll("\\", "/")}>)`,
      "جميع الملفات تحت .gm/ops/M8-android/ فقط. الدليل REPORT.md و![واجهة الرئيسية](home.png) و[عرض](demo.mp4).",
      "لا تضمن رابط [صفحة قديمة](https://example.com/api/v1/plugins/thread-pages/http/page?x=1).",
      "المرجع الخارجي: [لوحة](https://example.com/report).",
    ].join("\n");

    const atts = extractAttachmentsFromText(text, { projectRoot: root });
    const kinds = atts.map((a) => `${a.kind}:${path.basename(a.path ?? a.url ?? "")}`);
    expect(kinds).toContain("file:app-release.apk");
    expect(kinds).toContain("report:REPORT.md");
    expect(kinds).toContain("image:home.png");
    expect(kinds).toContain("video:demo.mp4");
    expect(kinds).toContain("link:report");
    expect(atts.some((a) => a.url?.includes("thread-pages"))).toBe(false);
    expect(atts.find((a) => a.kind === "file")?.sizeBytes).toBe(2048);
  });

  it("extracts highlights and caveats cleanly", () => {
    const res = extractHighlightsAndCaveats(
      [
        "- شهادة التوقيع الرسمية مطابقة.",
        "- نجحت 64 جلسة بلا اتصال بالعربية والإنجليزية.",
        "الاختبارات تمت بالمحاكاة دون أجهزة فعلية. الإطلاق HOLD.",
      ].join("\n"),
      "الدليل غير مكتمل وما زالت HOLD",
    );
    expect(res.highlights).toHaveLength(2);
    expect(res.caveats.length).toBeGreaterThanOrEqual(2);
  });
});

describe("evidence-media security & HTTP 206 streaming", () => {
  it("rejects UNC, relative, and null-byte paths", () => {
    expect(isSafeAbsoluteLocalPath("\\\\server\\share\\a.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("//server/share/a.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("relative/a.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("C:\\tmp\\a.png\0.txt")).toBe(false);
    expect(isSafeAbsoluteLocalPath("C:\\tmp\\a.png")).toBe(true);
  });

  it("parses valid and invalid byte ranges", () => {
    expect(parseByteRangeHeader("bytes=0-3", 10)).toEqual({ start: 0, end: 3 });
    expect(parseByteRangeHeader("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
    expect(parseByteRangeHeader("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseByteRangeHeader("bytes=10-12", 10)).toBe("invalid");
    expect(parseByteRangeHeader("items=0-3", 10)).toBe("invalid");
  });

  it("serves video bytes with HTTP 206 and rejects 416 out-of-range", async () => {
    const dir = makeTmpDir();
    const mp4 = path.join(dir, "sample.mp4");
    fs.writeFileSync(mp4, Buffer.from("0123456789abcdef"));

    const req = new Request("http://localhost/evidence-media", {
      headers: { range: "bytes=2-5" },
    });
    const res = await buildEvidenceMediaResponse(req, mp4);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 2-5/16");
    expect(await res.text()).toBe("2345");

    const badReq = new Request("http://localhost/evidence-media", {
      headers: { range: "bytes=99-120" },
    });
    const badRes = await buildEvidenceMediaResponse(badReq, mp4);
    expect(badRes.status).toBe(416);

    const uncRes = await buildEvidenceMediaResponse(
      new Request("http://localhost/evidence-media"),
      "\\\\evil\\share\\x.mp4",
    );
    expect(uncRes.status).toBe(400);
  });

  it("previews report text and blocks binary files", async () => {
    const dir = makeTmpDir();
    const md = path.join(dir, "REPORT.md");
    fs.writeFileSync(md, "# Verification\n64/64 passed");
    const okRes = await buildEvidenceTextResponse(md);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; text: string };
    expect(okBody.ok).toBe(true);
    expect(okBody.text).toContain("64/64 passed");

    const exe = path.join(dir, "evil.exe");
    fs.writeFileSync(exe, "MZ");
    const denied = await buildEvidenceTextResponse(exe);
    expect(denied.status).toBe(403);
  });

  it("refuses unsafe paths in openOrRevealLocalAsset", async () => {
    const unc = await openOrRevealLocalAsset("\\\\evil\\share\\run.apk", false);
    expect(unc.ok).toBe(false);
    const missing = await openOrRevealLocalAsset(path.join(makeTmpDir(), "nope.apk"), true);
    expect(missing.ok).toBe(false);
  });

  it("enforces EvidencePathPolicy roots, exact files, and blocks sensitive secret files", async () => {
    const allowedDir = makeTmpDir();
    const otherDir = makeTmpDir();
    const allowedReport = path.join(allowedDir, "REPORT.md");
    const secretFile = path.join(allowedDir, ".env");
    const secretKey = path.join(allowedDir, "signing.keystore");
    const outsideReport = path.join(otherDir, "outside.md");
    const exactRecorded = path.join(otherDir, "recorded.md");
    fs.writeFileSync(allowedReport, "ok");
    fs.writeFileSync(secretFile, "API_KEY=nope");
    fs.writeFileSync(secretKey, "key");
    fs.writeFileSync(outsideReport, "nope");
    fs.writeFileSync(exactRecorded, "allowed exact");

    expect(isSensitiveLocalFile(secretFile)).toBe(true);
    expect(isSensitiveLocalFile(secretKey)).toBe(true);
    expect(isSensitiveLocalFile(path.join(allowedDir, "cloudroom.db"))).toBe(true);
    expect(isSensitiveLocalFile(allowedReport)).toBe(false);

    const policy = {
      allowedRoots: [allowedDir],
      allowedExactFiles: [exactRecorded],
    };
    expect(isPathWithinPolicy(allowedReport, policy)).toBe(true);
    expect(isPathWithinPolicy(exactRecorded, policy)).toBe(true);
    expect(isPathWithinPolicy(outsideReport, policy)).toBe(false);
    expect(isPathWithinPolicy(secretFile, policy)).toBe(false);

    const blockedText = await buildEvidenceTextResponse(outsideReport, policy);
    expect(blockedText.status).toBe(403);
    const okText = await buildEvidenceTextResponse(allowedReport, policy);
    expect(okText.status).toBe(200);
    const blockedOpen = await openOrRevealLocalAsset(outsideReport, true, process.platform, policy);
    expect(blockedOpen.ok).toBe(false);
    expect(blockedOpen.error).toContain("outside allowed project roots");
  });

  it("starts every refusal with a code that the screen explains to the owner", async () => {
    const root = makeTmpDir();
    const outside = path.join(makeTmpDir(), "report.md");
    const inside = (name: string, content: string | Buffer) => {
      fs.writeFileSync(path.join(root, name), content);
      return path.join(root, name);
    };
    fs.writeFileSync(outside, "# Outside");
    const secret = inside(".env", "KEY=1");
    const program = inside("tool.exe", "MZ");
    const binary = inside("odd.log", Buffer.from([1, 0, 2]));
    const gone = path.join(root, "gone.md");
    const policy = { allowedRoots: [root], allowedExactFiles: [] };
    const opened = async (file: string) =>
      (await openOrRevealLocalAsset(file, true, process.platform, policy)).error;
    const read = async (file: string) =>
      ((await (await buildEvidenceTextResponse(file, policy)).json()) as { error?: string }).error;
    const linked = async (href: string) =>
      (await resolveAndPreviewChatFile(href, { projectSourcePath: root, policy })).error;

    for (const [name, answer] of Object.entries({ opened, read, linked })) {
      expect(await answer("\\\\server\\share\\report.md"), name).toMatch(/^FILE_PATH_INVALID: /);
      expect(await answer(outside), name).toMatch(/^FILE_OUTSIDE_PROJECTS: .*outside allowed project roots/);
      expect(await answer(secret), name).toMatch(/^FILE_PROTECTED: /);
      expect(await answer(gone), name).toMatch(/^FILE_NOT_FOUND: /);
    }
    for (const file of [program, binary, root]) {
      expect(await read(file), file).toMatch(/^FILE_TYPE_NOT_SHOWN: /);
    }
  });

  it("allows safe Cloudroom/Gemini artifact subtrees while strictly blocking secrets and databases", () => {
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\executive-center\\references\\ref1.png",
      ),
    ).toBe(false);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\executive-center\\browser-evidence\\cap.jpg",
      ),
    ).toBe(false);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\executive-center\\evidence-cache\\evc_1234.png",
      ),
    ).toBe(false);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\environment-git-worktree\\host-data\\worktrees\\thr_1\\Atlas\\android\\qa\\home.png",
      ),
    ).toBe(false);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\00000000-0000-4000-8000-000000000000\\scratch\\a31\\api37-01-home.png",
      ),
    ).toBe(false);
    expect(
      isSafeExternalWorkerArtifactPath(
        "C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\00000000-0000-4000-8000-000000000000\\scratch\\a31\\api37-01-home.png",
      ),
    ).toBe(true);

    // Strictly blocked secrets/internals even inside allowed roots or subtrees
    expect(
      isSensitiveLocalFile("C:\\Users\\demo\\.gui-cloudroom\\plugins\\executive-center\\data.db"),
    ).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\.gui-cloudroom\\cloudroom.db")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\.gemini\\antigravity\\mcp_config.json")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\.gemini\\config\\auth.json")).toBe(true);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\00000000-0000-4000-8000-000000000000\\.system_generated\\logs\\transcript.jsonl",
      ),
    ).toBe(true);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\environment-git-worktree\\host-data\\worktrees\\thr_1\\Atlas\\.env",
      ),
    ).toBe(true);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\environment-git-worktree\\host-data\\worktrees\\thr_1\\Atlas\\.git\\config",
      ),
    ).toBe(true);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gui-cloudroom\\plugins\\environment-git-worktree\\host-data\\worktrees\\thr_1\\Atlas\\release.keystore",
      ),
    ).toBe(true);
    expect(
      isSensitiveLocalFile(
        "C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\00000000-0000-4000-8000-000000000000\\scratch\\credentials.json",
      ),
    ).toBe(true);
    expect(
      isSafeExternalWorkerArtifactPath("C:\\Windows\\System32\\notepad.exe"),
    ).toBe(false);
  });

  it("mirrors external evidence to evidence-cache, serves fallback after deletion, prunes LRU, and handles ETag 304", async () => {
    const extDir = makeTmpDir();
    const stableDir = makeTmpDir();
    const cacheDir = makeTmpDir();

    const extImg = path.join(extDir, "shot.png");
    const stableImg = path.join(stableDir, "stable.png");
    const bytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const bytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6, 5]);
    fs.writeFileSync(extImg, bytes1);
    fs.writeFileSync(stableImg, bytes1);

    // Skips stable roots
    expect(
      await mirrorExternalEvidenceFile(stableImg, {
        cacheRoot: cacheDir,
        stableRoots: [stableDir],
      }),
    ).toBeNull();

    // Mirrors external file
    const cachedPath = await mirrorExternalEvidenceFile(extImg, {
      cacheRoot: cacheDir,
      stableRoots: [stableDir],
    });
    expect(cachedPath).toBeTruthy();
    expect(fs.existsSync(cachedPath!)).toBe(true);

    const policy = {
      allowedRoots: [stableDir],
      allowedExactFiles: [extImg],
      evidenceCacheRoot: cacheDir,
      stableRoots: [stableDir],
    };

    // ETag + 304 Not Modified on live file, then fresh 200 after overwrite
    const firstRes = await buildEvidenceMediaResponse(
      new Request("http://localhost/evidence-media"),
      extImg,
      policy,
    );
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("cache-control")).toBe("private, no-cache");
    const etag1 = firstRes.headers.get("etag");
    expect(etag1).toBeTruthy();

    const notModRes = await buildEvidenceMediaResponse(
      new Request("http://localhost/evidence-media", {
        headers: { "if-none-match": etag1! },
      }),
      extImg,
      policy,
    );
    expect(notModRes.status).toBe(304);

    fs.writeFileSync(extImg, bytes2);
    const futureTime = new Date(Date.now() + 2_000);
    fs.utimesSync(extImg, futureTime, futureTime);
    const updatedRes = await buildEvidenceMediaResponse(
      new Request("http://localhost/evidence-media", {
        headers: { "if-none-match": etag1! },
      }),
      extImg,
      policy,
    );
    expect(updatedRes.status).toBe(200);
    expect(updatedRes.headers.get("etag")).not.toBe(etag1);

    // Serving schedules a fire-and-forget mirror; settle it before deleting the
    // source so the cache deterministically holds the latest bytes. The first
    // call may join an in-flight mirror of older bytes; the second re-checks.
    const mirrorOpts = { cacheRoot: cacheDir, stableRoots: [stableDir] };
    await mirrorExternalEvidenceFile(extImg, mirrorOpts);
    await mirrorExternalEvidenceFile(extImg, mirrorOpts);

    // Delete original external file -> still serves from evidence-cache!
    fs.unlinkSync(extImg);
    const fallbackRes = await buildEvidenceMediaResponse(
      new Request("http://localhost/evidence-media"),
      extImg,
      policy,
    );
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("x-cc-evidence-source")).toBe("cache");
    expect((await fallbackRes.arrayBuffer()).byteLength).toBe(bytes2.length);

    // LRU pruning evicts oldest when exceeding maxCacheBytes
    const oldFile = path.join(extDir, "old.png");
    const newFile = path.join(extDir, "new.png");
    fs.writeFileSync(oldFile, Buffer.alloc(600, 1));
    fs.writeFileSync(newFile, Buffer.alloc(600, 2));
    const oldCache = await mirrorExternalEvidenceFile(oldFile, {
      cacheRoot: cacheDir,
      maxCacheBytes: 1_000,
      pruneTargetBytes: 700,
    });
    const tOld = new Date(Date.now() - 100_000);
    if (oldCache) fs.utimesSync(oldCache, tOld, tOld);
    const newCache = await mirrorExternalEvidenceFile(newFile, {
      cacheRoot: cacheDir,
      maxCacheBytes: 1_000,
      pruneTargetBytes: 700,
    });
    expect(newCache && fs.existsSync(newCache)).toBe(true);
    expect(oldCache && fs.existsSync(oldCache)).toBe(false);
  });
});
