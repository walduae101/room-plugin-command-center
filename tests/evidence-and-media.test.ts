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
  isSensitiveLocalFile,
  openOrRevealLocalAsset,
  parseByteRangeHeader,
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
});
