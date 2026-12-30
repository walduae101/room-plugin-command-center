// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { captureTaskBrowserEvidence, inspectTaskRuntimeResources, listBrowserPictures } from "../src/server/browser-and-terminal";
import { discoverHostCapabilities, resetCapabilityCacheForTest } from "../src/server/capability-registry";
import { ExecutiveCenterDb } from "../src/server/db";
import { enhanceGoalWithAi } from "../src/server/goal-planner";
import { buildEvidenceTextResponse, isSensitiveLocalFile } from "../src/server/evidence-media";
import { observeThreadEventForLoopGuard } from "../src/server/loop-guard";
import { evaluateAndRouteReviewTask, ownerHasControl } from "../src/server/orchestrator";
import { executeMergeProjects, previewMergeProjects } from "../src/server/project-merge";
import { wrapUntrustedData } from "../src/server/prompt-guard";
import { cleanFreeText, redactSensitiveText } from "../src/server/redaction";
import {
  markTakeoverHumanActive,
  requestAgentTakeoverHandoff,
  resumeTaskFromTakeover,
} from "../src/server/takeover";
import { extractThreadExecutionReceipt } from "../src/server/verification-harness";
import type { BoardSnapshot } from "../src/shared/ui-model";
import { byHand, createFakePluginHost, handBack, letCount } from "./by-hand";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

/** A temporary folder with these files, given by their paths below it. */
async function makeFolder(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-privacy-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

/** Made-up text in the shape of a real secret, built at run time so that no scanner finds one in this file. */
const fake = (length: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789") =>
  Array.from({ length }, (_, i) => alphabet[(i * 7 + 3 * length) % alphabet.length]).join("");
const HEX = "0123456789abcdef";

const SECRETS: ReadonlyArray<readonly [name: string, line: (secret: string) => string, secret: string]> = [
  ["GitHub classic token", (s) => `token ${s}`, `ghp_${fake(36)}`],
  ["GitHub fine-grained token", (s) => `token ${s}`, `github_pat_${fake(22)}_${fake(59)}`],
  ["GitHub app token", (s) => s, `ghs_${fake(36)}`],
  ["GitHub token after an escaped line break", (s) => `{"log":"push failed\\n${s}"}`, `ghp_${fake(36)}`],
  ["AWS access key id", (s) => `aws ${s}`, `AKIA${fake(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`],
  ["AWS secret in .env", (s) => `AWS_SECRET_ACCESS_KEY=${s}`, `${fake(20)}/${fake(19)}`],
  ["AWS secret that starts with a slash", (s) => `AWS_SECRET_ACCESS_KEY=${s}`, `/${fake(20)}/${fake(18)}`],
  ["AWS session token", (s) => `AWS_SESSION_TOKEN=${s}`, fake(120)],
  ["AWS credentials file", (s) => `aws_secret_access_key = ${s}`, `${fake(20)}/${fake(19)}`],
  ["Google API key", (s) => `key ${s}`, `AIza${fake(35)}`],
  ["Google access token", (s) => `got ${s}`, `ya29.${fake(60)}`],
  ["Google client secret", (s) => `"client_secret":"${s}"`, `GOCSPX-${fake(28)}`],
  ["Google client secret without a name", (s) => `use ${s} here`, `GOCSPX-${fake(28)}`],
  ["Google refresh token", (s) => `"refresh_token": "${s}"`, `1//0${fake(60)}`],
  ["Google service account id", (s) => `{"type":"service_account","private_key_id":"${s}"}`, fake(40, HEX)],
  ["Stripe live key", (s) => s, `sk_live_${fake(24)}`],
  ["Stripe webhook secret", (s) => `endpoint ${s}`, `whsec_${fake(32)}`],
  ["OpenAI project key", (s) => s, `sk-proj-${fake(48)}`],
  ["Anthropic key", (s) => s, `sk-ant-api03-${fake(80)}`],
  ["ElevenLabs key", (s) => `voice ${s}`, `sk_${fake(48, HEX)}`],
  ["Slack bot token", (s) => s, `xoxb-123456789012-1234567890123-${fake(24)}`],
  ["Slack app token", (s) => s, `xapp-1-A0123-1234567890-${fake(40)}`],
  ["Slack webhook", (s) => `https://hooks.slack.com/services/${s}`, `T0123456/B0123456/${fake(24)}`],
  ["Discord webhook", (s) => `https://discord.com/api/webhooks/123456789012345678/${s}`, fake(68)],
  ["Telegram bot token", (s) => `bot ${s}`, `123456789:${fake(35)}`],
  ["Telegram bot address", (s) => `https://api.telegram.org/bot${s}/sendMessage`, `123456789:${fake(35)}`],
  ["JWT", (s) => s, `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${fake(43)}`],
  ["Bearer header", (s) => `Authorization: Bearer ${s}`, fake(40)],
  ["Basic header", (s) => `Authorization: Basic ${s}`, fake(32)],
  ["Basic login on its own", (s) => `sent Basic ${s}`, Buffer.from("owner:Winter-2026").toString("base64")],
  ["private key", (s) => `-----BEGIN PRIVATE KEY-----\n${s}\n-----END PRIVATE KEY-----`, `${fake(64)}\n${fake(64)}`],
  ["private key without its END line", (s) => `-----BEGIN RSA PRIVATE KEY-----\n${s}`, `${fake(64)}\n${fake(64)}`],
  ["private key in JSON", (s) => `"private_key": "-----BEGIN PRIVATE KEY-----\\n${s}\\n-----END PRIVATE KEY-----\\n"`, fake(64)],
  ["cut private key in JSON", (s) => `"private_key": "-----BEGIN PRIVATE KEY-----\\n${s}`, fake(64)],
  ["Postgres address", (s) => `postgres://app:${s}@db.host:5432/app`, fake(16)],
  ["Redis address without a user", (s) => `redis://:${s}@cache.host:6379`, fake(16)],
  ["address with @ in the password", (s) => `postgres://app:${s}@db.host/app`, `pa@ss${fake(8)}`],
  ["signed address", (s) => `https://files.host/a.zip?sv=2026&sig=${s}&se=1`, fake(43)],
  ["token in an address", (s) => `https://app.host/cb#access_token=${s}&state=1`, fake(40)],
  [".env PASSWORD", (s) => `PASSWORD=${s}`, fake(12)],
  [".env DB_PASSWORD", (s) => `DB_PASSWORD=${s}`, fake(12)],
  [".env DB_PASS", (s) => `SMTP_PASS=${s}`, fake(12)],
  [".env short password", (s) => `DB_PASSWORD=${s}`, "a1b2c3"],
  [".env password made of words", (s) => `DB_PASSWORD="${s}"`, "correct horse battery"],
  ["password of plain letters", (s) => `password=${s}`, "supersecretvalue"],
  ["YAML password of plain letters", (s) => `password: ${s}`, "supersecretvalue"],
  ["JSON password", (s) => `{"user":"a","password": "${s}"}`, fake(14)],
  ["JSON short password", (s) => `{"user":"a","password":"${s}"}`, "admin"],
  ["JSON password with a quote in it", (s) => `{"password":"${s}"}`, `aB3\\"${fake(12)}`],
  ["JSON inside a JSON string", (s) => `"{\\"password\\":\\"${s}\\",\\"user\\":\\"a\\"}"`, fake(14)],
  ["JSON apiKey", (s) => `{"apiKey":"${s}"}`, fake(32)],
  ["JSON access_token", (s) => `{"access_token":"${s}"}`, fake(40)],
  ["YAML password", (s) => `password: ${s}`, fake(14)],
  ["YAML password one level down", (s) => `secret:\n  password: ${s}`, "hunter2x"],
  ["password that starts with an ordinary word", (s) => `password: ${s}`, "Password!2026"],
  ["Markdown password", (s) => `- **Password:** \`${s}\``, "Winter-2026"],
  ["Markdown key", (s) => `**API key**: ${s}`, fake(32)],
  ["password for a named service", (s) => `The password for the test server: ${s}`, "Winter-2026"],
  ["password of a named account", (s) => `Password (admin): ${s}`, "Winter-2026"],
  ["API key in a sentence", (s) => `Here is the API key: ${s}`, fake(32, HEX)],
  ["key on the next line", (s) => `API key:\n${s}`, fake(32, HEX)],
  ["--password x", (s) => `login --password ${s}`, fake(14)],
  ["--token=x", (s) => `login --token=${s}`, fake(20)],
  ["login in a curl call", (s) => `curl -s -u owner:${s} https://app.host/api`, "Winter-2026"],
  ["login for ssh", (s) => `sshpass -p '${s}' ssh root@app.host`, "Winter-2026"],
  ["signing store password", (s) => `storePassword=${s}`, fake(12)],
  ["signing key password", (s) => `keyPassword=${s}`, fake(12)],
  ["signing passwords in a keytool call", (s) => `keytool -genkeypair -keystore app.jks -storepass ${s} -keypass ${s}`, "Winter-2026"],
  ["signing passwords in an apksigner call", (s) => `apksigner sign --ks a.jks --ks-pass pass:${s} --key-pass=pass:${s} a.apk`, "Winter-2026"],
  ["signing password in a Gradle file", (s) => `release {\n  storePassword '${s}'\n}`, "Winter-2026"],
  ["signing password in a Unity script", (s) => `PlayerSettings.Android.keystorePass = "${s}";`, "Winter-2026"],
  ["password of a certificate", (s) => `openssl pkcs12 -in app.p12 -passin pass:${s}`, "Winter-2026"],
  ["login for sending mail", (s) => `auth: {\n  user: "me@app.host",\n  pass: "${s}",\n}`, "abcd efgh ijkl mnop"],
  ["environment of a server in YAML", (s) => `- name: DB_PASSWORD\n  value: ${s}`, "Winter-2026"],
  ["environment of a server in JSON", (s) => `[{"name":"ACCESS_TOKEN","value":"${s}"}]`, fake(32)],
  ["X-Api-Key header", (s) => `X-Api-Key: ${s}`, fake(32)],
  ["cookie", (s) => `Cookie: session=${s}`, fake(32)],
  ["cookie that ends with =", (s) => `Cookie: theme=; session=${s}`, `${fake(30)}==`],
  ["cookie next to a template", (s) => `curl -H "Cookie: session=${s}; theme=\${THEME}" http://localhost:3000`, fake(32)],
  ["second cookie on the line", (s) => `Cookie: theme=dark; sid=${s}`, fake(32)],
  ["cookie in a curl call", (s) => `curl -H 'Cookie: theme=dark; sid=${s}' https://app.host`, fake(32)],
  ["Set-Cookie", (s) => `Set-Cookie: sid=${s}; HttpOnly`, fake(32)],
  ["cookies as Node prints headers", (s) => `'set-cookie': [\n  'theme=dark; Path=/',\n  'sid=${s}; Path=/; HttpOnly'\n]`, fake(32)],
  ["cookie in a list of headers", (s) => `[ 'Set-Cookie', 'sid=${s}; HttpOnly' ]`, fake(32)],
  ["cookies in JSON", (s) => `{"set-cookie":["sid=${s}; Path=/","theme=dark"]}`, fake(32)],
  ["cookies in JSON inside a JSON string", (s) => `"{\\"set-cookie\\":[\\"a=1\\",\\"sid=${s}; Secure\\"]}"`, fake(32)],
  ["Azure storage", (s) => `AccountName=x;AccountKey=${s};EndpointSuffix=core.windows.net`, `${fake(86)}==`],
  ["ADO.NET", (s) => `Server=x;User Id=sa;Pwd=${s};`, fake(12)],
  ["npm token", (s) => s, `npm_${fake(36)}`],
  ["npmrc", (s) => `//registry.npmjs.org/:_authToken=${s}`, fake(36)],
  ["GitLab token", (s) => s, `glpat-${fake(20)}`],
  ["Hugging Face token", (s) => s, `hf_${fake(34)}`],
  ["Shopify token", (s) => s, `shpat_${fake(32, HEX)}`],
  ["DigitalOcean token", (s) => s, `dop_v1_${fake(64, HEX)}`],
  ["Supabase token", (s) => s, `sbp_${fake(40, HEX)}`],
  ["Vercel token", (s) => `VERCEL_TOKEN=${s}`, fake(24)],
  ["Cloudflare token", (s) => `CLOUDFLARE_API_TOKEN=${s}`, fake(40)],
  ["Twilio token", (s) => `TWILIO_AUTH_TOKEN=${s}`, fake(32, HEX)],
  ["PHP array", (s) => `'password' => '${s}',`, fake(12)],
  ["Arabic password", (s) => `كلمة المرور: ${s}`, fake(12)],
  ["Arabic password for a named service", (s) => `كلمة مرور قاعدة البيانات هي ${s}، ثم أعد التشغيل`, fake(12)],
  ["Arabic short password", (s) => `كلمة السر للخادم: ${s}`, "admin"],
  ["Arabic secret key", (s) => `المفتاح السري = «${s}»`, fake(24)],
  ["Arabic password in Markdown", (s) => `**كلمة المرور:** ${s}`, "Winter-2026"],
  ["Arabic password in everyday words", (s) => `الباسوورد حق السيرفر: ${s}`, "Winter-2026"],
  ["Arabic API key", (s) => `مفتاح الـ API: ${s}`, fake(32)],
  ["verification code", (s) => `verification code: ${s}`, "493817"],
  ["verification code in a sentence", (s) => `Your verification code is ${s}.`, "493817"],
  ["Arabic verification code", (s) => `رمز التحقق: ${s}`, "493817"],
];

const ORDINARY_LINES: readonly string[] = [
  "commit 6b836a3c1f0e4d2b9a8c7d6e5f4a3b2c1d0e9f8a merged into main",
  "request 3f2504e0-4f89-41d3-9a0c-0305e82c3301 finished in 1200 ms",
  "Updated node from v22.11.0 to v24.1.0-rc.2 and vitest to 4.0.8",
  "Order number: 4938172650, customer code: 493817, exit code: 1",
  "رقم الطلب: 4938172650 ورمز المنتج: 493817",
  "أضف حقل كلمة المرور إلى شاشة الدخول، ثم اختبر رمز التحقق",
  "كلمة المرور: يجب ألا تقل عن 8 أحرف، والمستخدم يختارها",
  "كلمة مروره محفوظة في C:\\Users\\demo\\.signin وعلى https://docs.host/login",
  "كلمة سريعة: OpenAI يعمل الآن",
  "ميزانية التوكن: 50000000 يوميًا، توكنات اليوم: 12345678 من 50000000",
  "استهلاك التوكنات حسب النموذج: claude-opus-5-6 ثم gpt-6-codex",
  "C:\\Users\\demo\\projects\\token-service\\src\\password.ts:120",
  "PWD=/home/owner/projects/app and token: ./config/token.txt",
  "secret: /run/secrets/db_password",
  "image digest sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  '"integrity": "sha512-9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08=="',
  "const token = getToken(); const secret = crypto.randomBytes(32);",
  "const token = req.headers.authorization; const password = process.env.DB_PASSWORD;",
  "interface Login { password: string; token: string | null; apiKey?: string }",
  "token: z.string().min(1), cookie: z.string().optional()",
  "if (token === expectedToken || password !== confirmPassword) return;",
  "items.map(token=>validateToken(token)); const next = { token: currentToken };",
  "fetch(url, { credentials: \"same-origin\", headers: { Authorization: `Bearer ${token}` } })",
  "password: undefined, token: null, secret: true, cookie: false",
  "API_KEY=${API_KEY} TOKEN=$TOKEN api_key: <your-api-key> password: ********",
  '{"type":"password","name":"password","label":"Password"}',
  'password: "Enter your password", token: "Token is required"',
  "connect(password=os.environ['DB_PASSWORD'], token=self.token, api_key=get_key())",
  "postgres://${user}:${password}@${host}/app",
  "max_tokens: 4096, total tokens: 128000, tokenCount=48213, token_type: bearer",
  "Basic configuration, basic functionality and Basic JavaScript support",
  "Authorization: token required, authorization: basic authentication over TLS",
  "Encryption key: AES-256-GCM, private key: RSA-2048, the password is argon2id-hashed",
  "SHA-1 of the signing key: 5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25",
  'grep -n "password: " src/server/config.ts && rg "token=" server.ts',
  "curl -u $API_USER:$API_KEY https://app.host && docker run -u 1000:1000 app",
  "apksigner sign --ks a.jks --ks-pass env:KS_PASS --key-pass file:pass.txt a.apk && keytool -storepass:env KS_PASS",
  "apksigner sign --ks-pass pass:$KS_PASS a.apk && openssl pkcs12 -passin pass:%P12_PASS% -passout stdin",
  "storePassword System.getenv(\"STORE_PASSWORD\"); keyPassword keystoreProperties['keyPassword']",
  "checks_pass: 100%, restore_pass: 1205/1205, user: Nova, pass: 45/45, bypass: enabled, 120 passing",
  '{"user":"Nova","pass":1200,"fail":0}, { name: "password", value: form.password }, {"name":"color-token","value":"#1D4ED8"}',
  '[{"key":"STORAGE_KEY","value":"settings-v2"},{"key":"FORGOT_PASSWORD","value":"Forgot your password?"}]',
  "- name: DB_PASSWORD\n  valueFrom:\n    secretKeyRef: db\n- name: MAX_TOKENS\n  value: 81920000\n- name: API_KEY\n  value: $API_KEY",
  "The password field is required and must be at least 8 characters",
  "See https://docs.host/api-keys?tab=tokens#create-token or mail owner@example.com",
  "git@github.com:owner/repo.git and http://localhost:3000/@vite/client",
  "task_m9x2k4_a1b2c3 started thread thr_9f8e7d6c5b4a at 2026-12-28T06:05:42Z",
  "background #1a2b3c, port 127.0.0.1:38457, 12:30:45",
  "design token: --space-16, card token: var(--radius-lg-2), deploy --token --skip-build-2",
];

/** Where a useful piece of the secret can still be read, or -1. */
function leakAt(text: string, secret: string): number {
  const need = Math.min(12, Math.ceil(secret.length * 0.6));
  for (let i = 0; i + need <= secret.length; i++) {
    const at = text.indexOf(secret.slice(i, i + need));
    if (at >= 0) return at;
  }
  return -1;
}

describe("the secret filter", () => {
  it.each(SECRETS)("hides: %s", (_name, line, secret) => {
    const cleaned = redactSensitiveText(line(secret));
    expect(leakAt(cleaned, secret), cleaned).toBe(-1);
    expect(cleaned).toContain("REDACTED");
    expect(redactSensitiveText(cleaned), "a second pass changes nothing").toBe(cleaned);
  });

  it.each(ORDINARY_LINES)("leaves alone: %s", (line) => {
    expect(redactSensitiveText(line)).toBe(line);
  });

  it("hides only the secret, not the text around it", () => {
    expect(redactSensitiveText(`{"user":"a","password":"${fake(14)}","port":5432}`)).toBe(
      '{"user":"a","password":"[REDACTED]","port":5432}',
    );
    expect(redactSensitiveText(`https://app.host/cb?token=${fake(20)}&page=2`)).toBe(
      "https://app.host/cb?token=[REDACTED]&page=2",
    );
    expect(redactSensitiveText("كلمة المرور: Winter-2026 ثم اضغط دخول")).toBe("كلمة المرور: [REDACTED] ثم اضغط دخول");
  });

  it("keeps the settings of a cookie: they prove how the sign-in is protected", () => {
    const sid = `sid=${fake(32)}`;
    const settings = "Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax";
    for (const [line, shown] of [
      [`set-cookie: ${sid}; ${settings}`, `set-cookie: [REDACTED]; ${settings}`],
      [`{"set-cookie":["${sid}; ${settings}","a=1; Secure"]}`, `{"set-cookie":["[REDACTED]; ${settings}","[REDACTED]; Secure"]}`],
      [`{\\"set-cookie\\":[\\"${sid}; Secure\\"]}`, `{\\"set-cookie\\":[\\"[REDACTED]; Secure\\"]}`],
      ["Set-Cookie: SameSite=None; Secure", "Set-Cookie: SameSite=None; Secure"],
      ["Set-Cookie: HttpOnly; Secure; SameSite=Lax", "Set-Cookie: HttpOnly; Secure; SameSite=Lax"],
      [`Cookie: Path=/; ${sid};`, "Cookie: [REDACTED]; Path=/"],
      ["Set-Cookie: sid=; Max-Age=0; Path=/;", "Set-Cookie: sid=; Max-Age=0; Path=/;"],
      ["Cookie: sid=<your session>", "Cookie: [REDACTED]"],
      ['document.cookie = "theme=" + theme + "; path=/"', 'document.cookie = "theme=" + theme + "; path=/"'],
      ["headers: { Cookie: `sid=${sid}; theme=dark` }", "headers: { Cookie: `sid=${sid}; theme=dark` }"],
    ]) {
      expect(redactSensitiveText(line!)).toBe(shown);
    }
  });

  it("stays fast on 1 MB of text, also on text made to slow it down", () => {
    const megabyte = (unit: string) => unit.repeat(Math.ceil(1_000_000 / unit.length));
    /** Processor time of this test: it does not grow while other programs keep the PC busy. */
    const ms = (text: string) => {
      const start = process.cpuUsage();
      redactSensitiveText(text);
      const { user, system } = process.cpuUsage(start);
      return (user + system) / 1000;
    };
    const log = megabyte("2026-12-28T06:05:42Z info GET /api/items?id=42 200 13ms request 3f2504e0-4f89-41d3 done\n");
    // The best of several runs, because the first ones also compile the code.
    expect(Math.min(...Array.from({ length: 5 }, () => ms(log)))).toBeLessThan(100);
    for (const unit of [
      "a", "-", " ", "\\", '"', "eyJ-", "sk-", "://a:", "token ", "token=", "token: a/", 'token: "a', "--token",
      "cookie: a=", "cookie: a=', 'b=", "cookie: a=\\", "-----BEGIN PRIVATE KEY----- ", "-----BEGIN PRIVATE KEY-----\n", "كلمة المرور ", "&a", "1234567890",
      "user: pass: ", "name: KEY, value: ",
    ]) {
      // A pattern that rescans the text from every position needs minutes here, not seconds.
      expect(ms(megabyte(unit)), JSON.stringify(unit)).toBeLessThan(2_000);
    }
    const almostLogin = Buffer.from(`${":".repeat(100_000)}\n`).toString("base64");
    expect(ms(`Basic ${almostLogin}`), "Basic").toBeLessThan(2_000);
  });
});

const TOKEN = `ghp_${fake(36)}`;
/** Where the code cuts its texts. A token that is cut before it is hidden is no longer recognised as one. */
const CUTS = [0, 80, 120, 140, 160, 180, 200, 220, 240, 300, 320, 400, 500, 600, 800, 1000, 1200, 1600, 2000, 4000, 6000, 8000];

/** Writes a text with the token in it, of at most `max` characters: 16 characters of the token stand before the cut. */
const writer = (cut: number) => (max = 9000) => {
  const before = Math.min(cut - 17, max - TOKEN.length - 1);
  return before > 0 ? `${"word ".repeat(before / 5 + 1).slice(0, before)} ${TOKEN}` : TOKEN;
};

/** The same for a text of which only the end is kept. */
const writerFromEnd = (cut: number) => `start ${TOKEN}${" word".repeat(cut).slice(0, cut - 16)}`;

/** Every place in a value where the token can still be read. */
function findToken(value: unknown, at = ""): string[] {
  if (typeof value === "string") {
    const found = Math.max(leakAt(value, TOKEN), leakAt(value, TOKEN.toLowerCase()));
    return found < 0 ? [] : [`${at}: ${value.slice(Math.max(0, found - 90), found + 20)}`];
  }
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => findToken(item, at ? `${at}.${key}` : key));
}

function findTokenInTables(db: Database.Database): string[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  return tables.flatMap((table) => findToken(db.prepare(`SELECT * FROM "${table}"`).all(), table));
}

describe("a secret in a text field never reaches the board", () => {
  it.each(CUTS)("no table keeps it, wherever the text is cut (%i)", (cut) => {
    const text = writer(cut);
    const sql = new Database(":memory:");
    const db = new ExecutiveCenterDb(sql);
    db.syncProjects([
      { id: "p1", name: text(), kind: "standard", gitRemoteUrl: `https://owner:${TOKEN}@github.com/o/r.git`, createdAt: 1, updatedAt: 1 },
    ] as never);
    db.updateProjectProfile({ projectId: "p1", name: text(), ultimateGoal: text(), gitRemoteUrl: `https://${TOKEN}@github.com/o/r.git` });
    db.updateProjectMemoryPinnedRules("p1", text());
    db.upsertProjectMemory({
      ...db.getProjectMemory("p1")!,
      achievedWork: [text()], architectureNotes: [text()], userPreferences: [text()], doNotBreak: [text()], pinnedOwnerRules: text(),
      sourceThreads: [{ threadId: "old", title: text(300), updatedAt: 1, messageCount: 1, archived: false, snippet: text(400) }],
    });
    const milestone = db.upsertMilestone({ projectId: "p1", title: text(), description: text() });
    db.upsertMilestone({ id: milestone.id, projectId: "p1", title: text(), description: text() });
    db.upsertSeat({ name: text(), role: text(), specialty: text() });
    const { seat } = db.hireProjectAgent({ projectId: "p1", name: text(), role: text(), specialty: text(), hireReason: text(), hiredBy: "gm" });
    db.retireProjectAgent({ seatId: seat.id, reason: text(), retiredBy: "gm" });

    const task = db.createTask({
      projectId: "p1", title: text(), targetOutcome: text(), description: text(),
      ownerKind: "human", humanOnlyReason: "physical_device_or_hardware", humanOnlyJustification: text(),
    });
    const command = { command: text(), kind: "test", status: "failed", exitCode: 1, durationMs: 1, outputTail: text() };
    db.updateTask(task.id, {
      title: text(), targetOutcome: text(), description: text(), approvalAuditNote: text(), criticSummary: text(),
      lastError: text(), blockedReason: text(), humanOnlyJustification: text(),
      handoffPackets: [{
        stepName: text(), stepIndex: 0, targetFiles: [], changedFiles: [], acceptanceCriteria: [text()], verifyCommands: [text()],
        commandsRun: [text()], criteriaResults: [{ criterion: text(), passed: true, proof: text() }], risks: [text()], summary: text(), createdAt: 1,
      }],
      lastExecutionReceipt: { capturedAt: 1, commands: [command], changedFiles: [], harnessPassed: false, harnessSummary: text() },
      stage: "blocked", blockedKind: "gm_dependency_hold",
      tournamentState: {
        active: true, triggeredAt: 1, winnerIndex: null,
        candidates: [{ index: 0, threadId: "t1", environmentId: null, modelLabel: "m", status: "failed", receiptPassed: false, diffLines: 1, summary: text() }],
      },
    } as never);
    const subtask = db.createSubtask({
      taskId: task.id, title: text(), ownerKind: "human", humanOnlyReason: "physical_device_or_hardware", humanOnlyJustification: text(),
    });
    db.updateSubtask(subtask.id, { title: text(), evidenceSummary: text(), humanOnlyJustification: text() });
    const attachment = { id: "a1", kind: "image", label: text(), caption: text(), path: "C:/work/shot.png", url: null, mimeType: "image/png" };
    const evidence = db.addEvidence({
      taskId: task.id, summary: text(), details: text(), attachments: [attachment], highlights: [text()], caveats: [text()],
    } as never);
    db.enrichEvidence(evidence.id, { attachments: [attachment], highlights: [text()], caveats: [text()] } as never);

    const design = {
      id: "d1", title: text(), concept: text(), layout: text(), palette: [text()], uxStrengths: text(), tradeoffs: text(),
      tags: [text()], recommended: true, previewSvg: `<svg><text>${text()}</text></svg>`,
    };
    const spec = { archetype: "general_clarification", title: text(), blocks: [{ type: "summary_header", title: text(), subtitle: text() }] };
    const answer = {
      selectedOptionId: "d1", quickReply: text(), customNote: text(),
      formValues: { serverUrl: text(), apiPath: [text()] }, parameters: { path: text() },
    };
    const decision = db.askDecision({
      projectId: "p1", taskId: task.id, prompt: text(), choices: [text()], recommendedChoices: [text()], recommendation: text(),
      designOptions: [design], appliedChoice: text(),
    });
    db.updateDecisionUiSpec(decision.id, spec as never);
    db.updateDecisionResponsePayload(decision.id, answer as never);
    db.recordTasteFromDecision(db.answerDecision(decision.id, text(), { selectedChoices: [text()], manualAnswer: text() }), [text()], text());
    db.upsertTastePreference({ projectId: "p1", trait: text(), category: text(), evidence: text() });

    const escalation = db.createEscalation({
      projectId: "p1", taskId: task.id, obstacleSummary: text(), rawDetails: text(), choices: [text()],
    });
    const solution = {
      rank: 1, title: text(), plainSummary: text(), pros: text(), cons: text(), effort: text(), risk: "low", confidence: 80,
      executionPlan: text(), recommended: true,
    };
    db.updateEscalation(escalation.id, {
      level: "human", obstacleSummary: text(), rawDetails: text(), plainSummary: text(), whyHumanNeeded: text(), recommendedAction: text(),
      choices: [text()], researchSolutions: [solution as never], resolutionSummary: text(),
    });
    db.updateEscalationUiSpec(escalation.id, spec as never);
    db.updateEscalationResponsePayload(escalation.id, answer as never);
    db.appendEscalationAttempt(escalation.id, { level: "project_gm", summary: text(), action: text() });

    const takeover = db.createTakeoverSession({
      taskId: task.id, projectId: "p1", threadId: "t1", kind: "manual_override", summary: text(),
      instructionsAr: text(), instructionsEn: text(), desktopAppName: text(),
    });
    db.updateTakeoverSession(takeover.id, {
      agentError: text(), summary: text(), instructionsAr: text(), instructionsEn: text(), desktopAppName: text(), ownerNote: text(),
    });
    db.updateTakeoverSession(takeover.id, { status: "human_active" });
    expect(db.holdForHandBack(task.id, text())).toBe(true);
    const wait = { code: "start_failed", ar: text(), en: text(), taskIds: [], retryAt: null, asked: true } as const;
    db.setTaskStartWait(task.id, { ...wait, taskIds: [] });
    db.updateTaskStartState(task.id, { retry: { ...wait, taskIds: [] } });
    db.saveBoardFacts("p1", { achievedWork: [text()], userPreferences: [text()] });

    db.recordOwnerDirective({ projectId: "p1", taskId: task.id, sourceKind: "ui", actionKind: "task_steer", summary: text(), details: text() } as never);
    db.recordProjectLesson({ projectId: "p1", triggerKind: "manual", antiPattern: text(), fixPattern: text() } as never);
    db.logActivity({ projectId: "p1", taskId: task.id, actorSeatId: null, kind: "note", summary: text() });
    db.addAgentMessage({ projectId: "p1", fromName: text(), body: text() });
    db.addProjectReferenceImage({ projectId: "p1", kind: "note", label: text(), noteText: text(), originalFilename: text() });
    db.upsertProviderHealth({
      providerId: "codex", status: "limited", reason: text(), displayName: text(),
      accounts: [{ id: "a", label: text(), plan: null, inUse: true, usable: false, limitedUntilMs: null, windows: [], pacingRegime: "standard", error: text() }],
    } as never);
    db.updateMergeItem(
      db.enqueueMergeItem({ projectId: "p1", taskId: task.id, environmentId: "env", branchName: "work" }).id,
      { lastError: text() },
    );
    db.setOvernightMission({ active: true, keepAwakeStatus: text(), projectIds: ["p1"], checkpoints: [{ projectId: "p1", note: text() }] } as never);
    db.setMorningHandover({ projects: [{ projectId: "p1", projectName: text(), verificationSummary: text() }], issues: [{ taskId: "t", title: text(), reason: text() }] } as never);

    expect(findTokenInTables(sql)).toEqual([]);
    expect(findToken(db.getSnapshot())).toEqual([]);
  });

  it("leaves ids, paths and links alone, so that everything still opens", () => {
    const odd = `token=${fake(24)}`;
    const record = {
      id: odd, taskId: odd, path: `C:/work/${odd}/a.png`, sourcePath: odd, ownedPaths: [odd], changedFiles: [odd], checkpointRef: odd,
      branchName: odd, url: `https://app.host/x?${odd}`, previewUrl: `http://localhost:3000/${odd}`, count: 3, done: false, none: null, missing: undefined,
    };
    expect(cleanFreeText(record)).toEqual(record);
    expect("missing" in cleanFreeText(record), "a patch keeps the fields that were sent empty").toBe(true);
    expect(cleanFreeText({ gitRemoteUrl: `https://owner:${TOKEN}@github.com/o/r.git` })).toEqual({ gitRemoteUrl: "https://github.com/o/r.git" });
    // Over SSH the user name belongs to the address, as Cloudroom keeps it too.
    for (const login of ["git", `git:${TOKEN}`]) {
      expect(cleanFreeText({ gitRemoteUrl: `ssh://${login}@github.com/o/r.git` })).toEqual({ gitRemoteUrl: "ssh://git@github.com/o/r.git" });
    }
    expect(cleanFreeText({ previewSvg: `<svg><text x="1">password: ${fake(12)}</text></svg>` })).toEqual({
      previewSvg: '<svg><text x="1">password: [REDACTED]</text></svg>',
    });
    // In an answer the name of the field can be what tells that the value is a password.
    expect(cleanFreeText({ formValues: { db_password: "Winter26", port: "5432" } })).toEqual({
      formValues: { db_password: "[REDACTED]", port: "5432" },
    });
  });
});

describe("a secret in a text field never leaves the plugin", () => {
  /** The real server on the SDK's test host, with a record of everything it sends out. */
  async function startPlugin(projectName: string) {
    const dir = await makeFolder();
    const out: Array<{ to: string; what: unknown }> = [];
    /** Goes back to the agent that asked, so it holds the agent's own words. */
    const resolved: unknown[] = [];
    const record = (to: string) => async (what: unknown) => {
      out.push({ to, what });
      return { ok: true };
    };
    let threads = 0;
    /** What the agents are waiting for, and their last answers. */
    const waiting = new Map<string, unknown[]>();
    const said = new Map<string, string>();
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        projects: {
          list: async () => [{ id: "proj_alpha", name: projectName, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 }],
          get: async () => ({ id: "proj_alpha", sources: [] }),
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            threads += 1;
            out.push({ to: `new thread ${threads}`, what: args });
            return makeThreadResponse({
              // Never the same twice: the phone hears only once a minute from a thread.
              id: `thr_${path.basename(dir)}_${threads}`, projectId: String(args.projectId), environmentId: `env_${threads}`, title: String(args.title ?? ""),
            });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_alpha", archivedAt: null, deletedAt: null, status: "active" } as never),
          list: async () => [{ id: "old_chat", title: projectName, visibility: "visible", createdAt: 1, updatedAt: 1 }],
          stop: async () => ({ ok: true }),
          update: record("thread title"),
          output: async ({ threadId }: { threadId: string }) => ({ output: said.get(threadId) ?? "" }),
          send: record("thread message"),
          interactions: {
            list: async ({ threadId }: { threadId: string }) => waiting.get(threadId) ?? [],
            resolve: async (args: { interactionId: string }) => {
              for (const [id, items] of waiting) {
                waiting.set(id, items.filter((i) => (i as { id: string }).id !== args.interactionId));
              }
              resolved.push(args);
            },
          },
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: { get: async () => null, diffFiles: async () => ({ files: [] }) },
        cloudroom: { phonePush: record("phone") },
      } as never,
    });
    Object.assign(bb, {
      experimental_aiServices: {
        complete: async (args: unknown) => {
          out.push({ to: "AI prompt", what: args });
          throw new Error(`401 Incorrect API key provided: ${TOKEN}`);
        },
      },
    });
    await plugin(bb);

    const rpc = async (name: string, input: unknown) => {
      const answer = await harness.behavior.callRpc(name, input);
      out.push({ to: `answer of ${name}`, what: answer });
      return answer as Record<string, never>;
    };
    const tool = async (name: string, input: object, pluginMetadata: Record<string, string> = { boardRole: "gm" }) => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata });
      const { tools, instructions } = await harness.behavior.resolveAgentConfiguration(ctx);
      out.push({ to: `instructions of ${pluginMetadata.boardRole}`, what: instructions });
      const raw = await tools.find((t) => t.name === name)!.execute(input as never, ctx as never);
      const answer = typeof raw === "string" ? raw : JSON.stringify(raw);
      out.push({ to: `answer of ${name}`, what: answer });
      expect(answer, `${name} did its work`).not.toMatch(/"?(?:error|isError)"?\s*:\s*(?:true|")|^Error/);
      return answer;
    };
    const board = async () => ((await rpc("getBoardSnapshot", null)) as unknown as { snapshot: BoardSnapshot }).snapshot;
    const fail = (threadId: string, error: string) =>
      harness.behavior.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: threadId }), error });
    return { bb, harness, rpc, tool, board, fail, out, waiting, said, resolved };
  }

  it("not in a text whose end is cut off, or of which only the end is kept", async () => {
    const failing = (command: string) => ({
      type: "item/completed", data: { item: { type: "commandExecution", command, exitCode: 1, aggregatedOutput: writerFromEnd(400) } },
    });
    for (const cut of [120, 140, 400]) {
      const event = failing(writer(cut)());
      const [, , third] = [1, 2, 3].map(() => observeThreadEventForLoopGuard(`thr_${cut}`, event));
      expect(third?.kind).toBe("repeated_command_failure");
      expect(findToken(third)).toEqual([]);
      const list = async () => [event];
      expect(findToken(await extractThreadExecutionReceipt({ sdk: { threads: { events: { list } } } } as never, "t"))).toEqual([]);
    }
    // A long secret in front makes room for text that would otherwise lie behind the cut.
    const key = `-----BEGIN PRIVATE KEY-----\n${fake(1200)}\n-----END PRIVATE KEY-----\n`;
    for (let filler = 600; filler < 800; filler += 4) {
      expect(findToken(wrapUntrustedData("report", `${key}${"x".repeat(filler)} ${TOKEN}`, 1000))).toEqual([]);
    }
  });

  it("not in the error of a call that fails, which the caller sees and Cloudroom writes into its log file", async () => {
    const { harness, rpc, board } = await startPlugin("Alpha");
    const { threadId } = (await rpc("ensureGmThread", {})) as unknown as { threadId: string };
    await byHand(harness).createTask({ projectId: "proj_alpha", title: "Sign in" });
    const { id: taskId } = (await board()).tasks[0]!;
    await rpc("dispatchTask", { taskId, force: true });
    const refuse = async () => {
      throw new Error(`Incorrect API key provided: ${TOKEN}`);
    };
    harness.sdk.stub("threads.send", refuse);
    harness.sdk.stub("threads.spawn", refuse);
    const switchGm = { action: "switch_agent_model", projectId: "proj_alpha", seatId: "seat_gm" };
    const seen = {
      gm: await harness.behavior.callAgentTool("hq_model_controller", switchGm, { threadId }),
      owner: await rpc("steerRunningTask", { taskId, message: "Go on" }).catch((err: Error) => err.message),
    };
    for (const what of Object.values(seen)) expect(JSON.stringify(what)).toContain("Incorrect API key provided: ");
    expect(findToken(seen)).toEqual([]);
  });

  it("refuses a check command with a key in it: without the key it would check something else", async () => {
    const { rpc, board } = await startPlugin("Alpha");
    const save = (...verifyCommands: string[]) =>
      rpc("updateProjectOrchestrationConfig", { projectId: "proj_alpha", verifyCommands }).then(() => "saved", (err: Error) => err.message);
    const saved = async () => (await board()).projects.find((p) => p.projectId === "proj_alpha")!.verifyCommands;
    const withKey = `flutter build apk --dart-define=API_KEY=${fake(24)}`;
    await rpc("setLocale", { locale: "en" });
    expect(await save("npm test", withKey)).toMatch(/contains a password or a key/);
    await rpc("setLocale", { locale: "ar" });
    expect(await save(withKey)).toContain("كلمة مرور أو مفتاح");
    expect(await saved()).toEqual([]);
    expect(await save("npm test", "npm run test:api-key")).toBe("saved");
    expect(await saved()).toEqual(["npm test", "npm run test:api-key"]);
  });

  it.each([0, 140, 180, 200, 300, 600, 1200])("not in a message, prompt, event, log or answer (%i)", async (cut) => {
    const text = writer(cut);
    const { bb, harness, rpc, tool, board, fail, out, waiting, said, resolved } = await startPlugin(text(300));
    const projectId = "proj_alpha";
    const projectGm = { boardRole: "project_gm", projectId };
    await rpc("updatePhonePushSettings", { settings: { enabled: true, quietHoursEnabled: false } });
    await rpc("setProjectAutonomy", { projectId, autonomyMode: "full_autonomous", maxConcurrentSwarms: 8 });
    await letCount(harness);

    /** A new task with its agent at work. */
    const startTask = async () => {
      const before = new Set((await board()).tasks.map((t) => t.id));
      await byHand(harness).createTask({ projectId, title: text(200), targetOutcome: text(500), description: text(4000) });
      const id = (await board()).tasks.find((t) => !before.has(t.id))!.id;
      if (!(await board()).tasks.find((t) => t.id === id)!.activeThreadId) await rpc("dispatchTask", { taskId: id, force: true });
      const { activeThreadId } = (await board()).tasks.find((t) => t.id === id)!;
      expect(activeThreadId).toBeTruthy();
      return { id, threadId: activeThreadId!, worker: { boardRole: "worker", taskId: id } };
    };

    await rpc("updateProjectProfile", { projectId, ultimateGoal: text(8000) });
    await rpc("updateProjectMemoryRules", { projectId, pinnedOwnerRules: text(4000) });
    await rpc("addProjectLesson", { projectId, antiPattern: text(320), fixPattern: text(320) });
    await rpc("addProjectReferenceNote", { projectId, label: text(160), noteText: text(8000) });
    await rpc("addProjectReferenceLink", { projectId, label: text(160), url: "https://app.host/docs", noteText: text(8000) });
    await rpc("upsertTastePreference", { projectId, trait: text(80), category: text(40), evidence: text(240) });
    await tool("hq_set_project_goal", { projectId, ultimateGoal: text(8000) });
    await tool("hq_manage_milestones", { action: "upsert", projectId, title: text(200), description: text(1000) });

    const steered = await startTask();
    await rpc("updateTask", { id: steered.id, title: text(200), targetOutcome: text(500), description: text(4000) });
    await byHand(harness).createSubtask({ taskId: steered.id, title: text(240) });
    await rpc("steerRunningTask", { taskId: steered.id, message: text(2000) });
    await tool("hq_steer_or_stop_agent", { action: "steer", taskId: steered.id, message: text(2000) });
    await tool("hq_manage_subtasks", { action: "add", taskId: steered.id, title: text(240) });
    await tool("hq_replan_project_scope", {
      projectId, reason: text(500), addTasks: [{ title: text(200), targetOutcome: text(500), subtasks: [text(240)] }],
      updateTasks: [{ taskId: steered.id, title: text(200), targetOutcome: text(500), addSubtasks: [text(240)] }],
    });
    await rpc("sendExecutiveGmFollowUp", { prompt: text(2000), label: text(160), projectId });
    await rpc("sendExecutiveGmFollowUp", { prompt: text(2000), projectId });

    // Evidence, review by the GM, and the owner's decisions about finished work.
    const reviewed = await startTask();
    await tool("hq_worker_progress", { taskId: reviewed.id, progressPct: 40, note: text(600) }, reviewed.worker);
    const subtaskId = (await board()).subtasks.find((s) => s.taskId === steered.id)!.id;
    await tool("hq_worker_subtask_done", { subtaskId, status: "done", evidenceSummary: text(1000) }, steered.worker);
    await tool("hq_worker_submit_evidence", {
      taskId: reviewed.id, summary: text(500), details: text(8000), highlights: [text(320)], caveats: [text(320)],
      attachments: [{ kind: "link", label: text(180), caption: text(320), url: "https://app.host/report" }],
      handoffPacket: { acceptanceCriteria: [text(260)], commandsRun: [text(260)], risks: [text(240)], summary: text(600) },
    }, reviewed.worker);
    await tool("hq_worker_progress", { taskId: reviewed.id, stage: "review", note: text(600) }, reviewed.worker);
    await byHand(harness).delegateTaskToGm({ taskId: reviewed.id, note: text(600) });
    await tool("hq_gm_review_task", { taskId: reviewed.id, action: "request_revision", auditNote: text(600), revisionGuidance: text(1500) });
    await byHand(harness).requestTaskChanges({ taskId: reviewed.id, feedback: text(2000) });
    await rpc("submitEvidence", { taskId: reviewed.id, summary: text(500), details: text(8000), highlights: [text(320)], caveats: [text(320)] });
    await byHand(harness).approveTask({ taskId: reviewed.id, note: text(1000) });
    await rpc("reopenAutoApprovedTask", { taskId: reviewed.id, reason: text(400) });

    // Questions to the owner and the answers.
    const openDecision = async () => (await board()).decisions.find((d) => d.status === "open")!;
    await tool("hq_ask_owner_decision", {
      projectId, taskId: steered.id, prompt: text(200), choices: [text(90), "Other"], recommendedChoices: [text(90)], recommendation: text(240),
      details: text(600),
    });
    await byHand(harness).submitDecisionAnswers({
      answers: [{ id: (await openDecision()).id, selectedChoices: [text(90)], manualAnswer: text(1000), responsePayload: { customNote: text(500) } }],
    });
    await byHand(harness).askDecision({ projectId, prompt: text(600), choices: [text(160)], recommendation: text(600) });
    await byHand(harness).submitDecisionAnswers({ answers: [{ id: (await openDecision()).id, selectedChoices: [text(160)], manualAnswer: text(1000) }] });
    const design = {
      title: text(90), concept: text(320), layout: text(240), uxStrengths: text(240), tradeoffs: text(240), tags: ["calm"],
      previewSvg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${text(400)}</text></svg>`,
    };
    await tool("hq_propose_design_options", {
      projectId, taskId: steered.id, prompt: text(200), options: ["a", "b", "c"].map((id) => ({ id, ...design })), withoutPictures: text(200),
    });

    // An obstacle on its way up: worker, Project GM, Executive GM, owner, research, the owner's choice.
    const ask = { choices: [text(160), "Wait"], prompt: text(600) };
    const stuck = await startTask();
    const escalationOf = async (taskId: string) => (await board()).escalations.find((e) => e.taskId === taskId && e.level !== "resolved")!;
    await tool("hq_worker_request_help", { taskId: stuck.id, ...ask }, stuck.worker);
    await tool("hq_resolve_escalation", {
      escalationId: (await escalationOf(stuck.id)).id, resolutionSummary: text(600), workerGuidance: text(2000), action: "steer",
    });
    await tool("hq_worker_request_help", { taskId: stuck.id, ...ask }, stuck.worker);
    const escalationId = (await escalationOf(stuck.id)).id;
    await tool("hq_escalate_to_executive", { escalationId, l1Summary: text(500), whatWasTried: text(1200) }, projectGm);
    await tool("hq_worker_request_help", { taskId: stuck.id, ...ask }, stuck.worker);
    await tool("hq_escalate_to_human", {
      escalationId, plainSummary: `Payment is needed: ${text(180)}`, whyHumanNeeded: text(240), recommendedAction: text(90), choices: [text(90)],
    });
    await tool("hq_submit_research_options", {
      escalationId,
      solutions: [1, 2, 3].map((rank) => ({
        rank, title: text(120), plainSummary: text(320), pros: text(260), cons: text(260), effort: text(80), executionPlan: text(1200), recommended: rank === 1,
      })),
    }, { boardRole: "research_advisor", escalationId });
    await byHand(harness).applyEscalationChoice({ escalationId, choice: text(90), manualGuidance: text(1200) });

    // The owner takes over, leaves a note and hands back.
    const held = await startTask();
    await tool("hq_worker_request_help", {
      taskId: held.id, ...ask, takeoverKind: "browser_auth", targetUrl: "https://app.host/login", desktopAppName: text(200), instructionsForHuman: text(400),
    }, held.worker);
    const { session } = (await rpc("takeOverTaskLive", { taskId: held.id })) as unknown as { session: { id: string } };
    await tool("hq_steer_or_stop_agent", { action: "steer", taskId: held.id, message: text(2000) });
    await handBack(harness, session.id, text(800));

    // The team: hiring, letting go, messages.
    await tool("hq_hire_project_agent", { projectId, name: text(80), role: text(120), specialty: text(400), hireReason: text(300) });
    const hired = (await board()).seats.find((s) => s.projectId === projectId && s.lifecycleStatus === "active")!;
    await tool("hq_message_agent", { projectId, toSeatId: hired.id, body: text(1400) });
    await tool("hq_retire_project_agent", { seatId: hired.id, reason: text(300) });
    await rpc("upsertAgentSeat", { name: text(80), role: text(120), specialty: text(400) });

    // An agent that waits for permission, asks the owner, and reports at the end.
    const asking = await startTask();
    const choice = `Use ${text(140)}`;
    const interactions = [
      { id: "int_1", status: "pending", payload: { kind: "approval", reason: text(400), subject: { kind: "command", command: `rm -rf dist; ${text(700)}` } } },
      {
        id: "int_2",
        status: "pending",
        payload: {
          kind: "user_question",
          questions: [{
            id: "q1", prompt: `Which API key? ${text(480)}`,
            options: [{ value: choice, label: text(200), description: text(200) }, { value: "other", label: "Another one" }],
          }],
        },
      },
    ];
    waiting.set(asking.threadId, interactions);
    await harness.behavior.emitThreadEvent("interaction.pending", {
      thread: makeThreadResponse({ id: asking.threadId }), interaction: interactions[1] as never,
    });
    const cards = (await board()).pendingInteractions!;
    expect(cards.map((c) => c.id), "the GM is asked for the permission, the owner only the question").toEqual(["int_2"]);
    const [shown] = cards.find((c) => c.id === "int_2")!.questions;
    await rpc("respondPendingInteraction", {
      threadId: asking.threadId, interactionId: "int_2", category: "user_question", answers: { q1: { selected: [shown!.options[0]!.id] } },
    });
    expect(resolved, "the agent gets the option that it offered").toMatchObject([{ resolution: { answers: { q1: { selected: [choice] } } } }]);
    await tool("hq_answer_permission_request", { interactionId: "int_1", decision: "deny", reason: text(600) }, projectGm);
    const report = `- Built and verified ${text(7000)}\n- HOLD ${text(400)}`;
    said.set(asking.threadId, report);
    await rpc("getTaskApprovalPackage", { taskId: asking.id });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: asking.threadId }), lastAssistantText: report,
    });
    expect((await board()).evidence.some((e) => e.taskId === asking.id), "the report is stored as evidence").toBe(true);

    // A new GM reads the old chats, and the end of the room it replaces.
    await rpc("syncProjectMemory", { projectId, force: true });
    const { threadId: oldRoom } = (await rpc("ensureGmThread", {})) as unknown as { threadId: string };
    said.set(oldRoom, writerFromEnd(1600));
    await rpc("ensureGmThread", { forceRecreate: true });
    await enhanceGoalWithAi(bb, new ExecutiveCenterDb(bb.storage.database()), { projectId, rawGoal: text(8000) });

    // An agent that stops with an error, again and again.
    const failing = await startTask();
    for (let i = 0; i < 6; i++) {
      const now = (await board()).tasks.find((t) => t.id === failing.id)!;
      if (now.activeThreadId) await fail(now.activeThreadId, `Error: cannot push ${text()}`);
    }

    out.push({ to: "events", what: harness.inspection.realtimeSignals }, { to: "logs", what: harness.inspection.logEntries });
    for (const to of ["phone", "AI prompt", "thread message"]) expect(out.some((o) => o.to === to), to).toBe(true);
    expect(out.flatMap(({ to, what }) => findToken(what, to))).toEqual([]);
    expect(findTokenInTables(bb.storage.database() as never)).toEqual([]);
  }, 120_000);
});

const SECRET_FILES = [
  ".env", ".env.local", ".env.production", "prod.env", ".env-production", ".env_old", ".env~", ".env (1)",
  "app.env.local", "env.txt", ".envrc", ".dev.vars", ".npmrc", ".netrc", "_netrc", ".git-credentials", "id_rsa",
  "id_ed25519", "github_rsa", "deploy_key", "deploy-key.txt", "server.pem", "server.key", "cert.p12", "cert.pfx",
  "upload.jks", "upload.keystore", "platform.pk8", "key.properties", "local.properties", "keystore.properties",
  "signing.properties", "google-services.json", "GoogleService-Info.plist", "GoogleService-Info-Prod.plist",
  "serviceAccountKey.json", "service-account.json", "service_account.json", "service_account-prod.json",
  "firebase-adminsdk-abc.json", "my-app-firebase-adminsdk-x1y2-abc123.json",
  "client_secret_123.apps.googleusercontent.com.json", "client_secret.json", "credentials.json", "credentials",
  "token.json", "tokens.json", "secrets.json", "secrets.yaml", "secret.txt", "kubeconfig", "kubeconfig.yaml",
  "kubeconfig-prod", "prod.kubeconfig", "appsettings.json", "appsettings.Production.json", "local.settings.json",
  "settings.local.json", "terraform.tfvars", "terraform.tfstate", "prod.tfstate", "wp-config.php",
  "wp-config-prod.php", "data.db", "Login Data", "Web Data", "Cookies", "cookies.txt", "logins.json",
  "passwords.txt", "password.md", "AuthKey_ABC123.p8", "play-store-key.json", "play_store_key.json",
  "pc-api-1234567-89-abc.json", "api.key.json", "auth.json", ".pypirc", ".vault_pass", ".vault-token", ".htpasswd",
  ".s3cfg", ".mcp.json", "mcp.json", "claude_desktop_config.json", "rootkey.csv", "me_accessKeys.csv",
  "github-recovery-codes.txt", "wallet.dat", "كلمات السر.txt", "كلمة المرور.docx", "sftp-config.json", ".ftpconfig",
];
const ORDINARY_FILES = [
  "README.md", "app.ts", "package.json", "tsconfig.json", "vite.config.ts", "vite-env.d.ts", "env.d.ts", "env.ts",
  "environment.ts", "config.json", "manifest.json", "keyboard.json", "monkey.json", "hotkeys.json", "key.ts",
  "keys.ts", "token.ts", "tokens.css", "design-tokens.json", "cookies.ts", "cookie-banner.tsx", "Cookies.tsx",
  "deploy.yml", "deploy-keyboard.md", "kubernetes.yaml", "wp-config-sample.php", "Info.plist", "index.html",
  "report.pdf", "verify_result.json", "data.json", "server.ts", "service.json", "services.json", "accounts.json",
  "account.json", "backup.json", "codes.txt", "recovery.md", "history.md", "app.log", "settings.ts",
  "properties.json", "build.properties", "web.config", "Database.cs", "wallet.ts", "كلمات.txt", "السرعة.md",
  // Pictures of a password page are the proof that it works.
  "forgot-password.png", "change_password_dark.webp", "password-reset.mp4", "صفحة كلمة المرور.png",
];

describe("files that hold secrets", () => {
  const places = (name: string) => [`C:\\work\\app\\${name}`, `/home/me/app/${name}`];

  it("are recognised by their names", () => {
    expect(SECRET_FILES.filter((name) => !places(name).every((file) => isSensitiveLocalFile(file)))).toEqual([]);
  });

  it("are not confused with ordinary files", () => {
    expect(ORDINARY_FILES.filter((name) => places(name).some((file) => isSensitiveLocalFile(file)))).toEqual([]);
  });

  it("do not open as text in the evidence window", async () => {
    const dir = await makeFolder({ "report.json": "{}", "serviceAccountKey.json": "{}", "android/key.properties": "storePassword=x" });
    const open = async (name: string) =>
      (await buildEvidenceTextResponse(path.join(dir, name), { allowedRoots: [dir] })).status;
    expect(await open("report.json")).toBe(200);
    expect(await open("serviceAccountKey.json")).toBe(403);
    expect(await open("android/key.properties")).toBe(403);
  });
});

describe("a project merge leaves secrets and what Git ignores in the source", () => {
  const TIME = 180_000;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

  async function filesBelow(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/"))
      .sort();
  }

  async function merge(
    source: string,
    locale: "ar" | "en",
    options: { fileMode?: "root" | "subfolder"; excludeHeavyDirs?: boolean } = {},
  ) {
    const target = await makeFolder({ ".gitignore": "*.tmp\n" });
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale(locale);
    db.syncProjects([
      { id: "nova", name: "Nova", kind: "standard", gitRemoteUrl: null, sources: [{ path: source, isDefault: true }] },
      { id: "atlas", name: "Atlas", kind: "standard", gitRemoteUrl: null, sources: [{ path: target, isDefault: true }] },
    ] as never);
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const room = {
      log,
      realtime: { publish: () => undefined },
      sdk: { threads: { list: async () => [] }, projects: { update: async () => ({}) } },
    } as never;
    const input = { sourceProjectIds: ["nova"], targetProjectId: "atlas", ...options };
    const preview = await previewMergeProjects(room, db, input);
    const result = await executeMergeProjects(room, db, input);
    expect(preview.totals.files, "the preview promises what is copied").toBe(result.copiedFiles);
    expect(preview.warnings, "the preview says it before the merge").toEqual(expect.arrayContaining(result.warnings));
    const copied = await filesBelow(result.destinationDirs[0]!.destDir);
    return { copied, notes: result.warnings };
  }

  const shown = (names: string[]) => names.map((name) => `\u2068${name}\u2069`);

  it.each([
    ["root", "ar", ".gitignore.from-nova"],
    ["subfolder", "en", ".gitignore"],
  ] as const)("and names them (files into: %s, language: %s)", async (fileMode, locale, ignoreFile) => {
    const source = await makeFolder({
      ".gitignore": "*.log\n/private-notes/\ncustomers.csv\nnode_modules/\n/build/*.js\n",
      "src/app.ts": "", "kept.log": "", "debug.log": "", "customers.csv": "", "private-notes/plan.md": "",
      "android/key.properties": "", "serviceAccountKey.json": "", "my-app-firebase-adminsdk-a1b2c.json": "", "prod.env": "",
      ".aws/config": "", "node_modules/pkg/index.js": "", "build/app.js": "",
      "tools/.gitignore": "local.txt\n", "tools/run.sh": "", "tools/local.txt": "",
    });
    git(source, "init", "-q");
    // A file that Git tracks belongs to the project, whatever the ignore file says.
    git(source, "add", "-f", "kept.log");
    // A repository inside the source has ignore rules of its own. Its history can lie elsewhere, as with a submodule:
    // then `.git` is a file that leads there.
    git(path.join(source, "tools"), "init", "-q", "--separate-git-dir", path.join(await makeFolder(), "tools.git"));

    const { copied, notes } = await merge(source, locale, { fileMode });
    expect(copied.filter((file) => fileMode !== "root" || file !== ".gitignore")).toEqual(
      [ignoreFile, "kept.log", "src/app.ts", "tools/.gitignore", "tools/run.sh"],
    );
    const names = shown([
      ".aws/", "android/key.properties", "my-app-firebase-adminsdk-a1b2c.json", "prod.env", "serviceAccountKey.json",
      "customers.csv", "debug.log", "private-notes/", "tools/local.txt",
    ]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`: ${names.join(locale === "ar" ? "، " : ", ")}. `);
    expect(notes[0]).toContain(locale === "ar" ? "مجلد «Nova»" : 'the folder of "Nova"');
  }, TIME);

  it("lets the server answer while it copies from a slow disk", async () => {
    const source = await makeFolder(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.txt`, ""])));
    let turns = 0;
    const others = setInterval(() => (turns += 1), 1);
    const turnsAtCopy = new Set<number>();
    const copyFile = fs.copyFileSync;
    const slowDisk = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to) => {
      for (const end = performance.now() + 30; performance.now() < end; );
      turnsAtCopy.add(turns);
      copyFile(from, to);
    });
    try {
      expect((await merge(source, "en")).copied).toHaveLength(12);
    } finally {
      slowDisk.mockRestore();
      clearInterval(others);
    }
    expect(turnsAtCopy.size).toBeGreaterThan(3);
  }, TIME);

  it("copies heavy folders that the owner asked for, also when Git ignores them", async () => {
    const source = await makeFolder({
      ".gitignore": "node_modules/\n/build/*.js\n", "build/app.js": "", "node_modules/pkg/index.js": "", "node_modules/pkg/.env": "",
    });
    git(source, "init", "-q");
    const { copied, notes } = await merge(source, "en", { excludeHeavyDirs: false });
    expect(copied).toEqual([".gitignore", "build/app.js", "node_modules/pkg/index.js"]);
    expect(notes).toEqual([expect.stringContaining(`: ${shown(["node_modules/pkg/.env"])}. `)]);
  }, TIME);

  it("goes by the names alone without Git, and says so when a repository cannot be read", async () => {
    const plain = await makeFolder({ "a.txt": "", "debug.log": "" });
    expect(await merge(plain, "en")).toEqual({ copied: ["a.txt", "debug.log"], notes: [] });

    const many = Array.from({ length: 23 }, (_, i) => `${10 + i}.env`);
    const broken = await makeFolder({ ".git/HEAD": "ref: refs/heads/main", "a.txt": "", ...Object.fromEntries(many.map((n) => [n, ""])) });
    const { copied, notes } = await merge(broken, "ar");
    expect(copied).toEqual(["a.txt"]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain(`: ${shown(many.slice(0, 20)).join("، ")} و3 غيرها. `);
    expect(notes[1]).toContain("إعدادات Git في «Nova»");
  }, TIME);
});

describe("the automatic picture of the browser", () => {
  type Page = { tabId: string; url: string; title?: string };
  const KEYS: Page = { tabId: "keys", url: "https://console.example.com/settings/keys", title: "API keys" };
  const APP: Page = { tabId: "app", url: "http://localhost:5173/", title: "App under test" };

  afterEach(() => resetCapabilityCacheForTest());

  /** A task at work in "chat_1", and Cloudroom's browser with the pages that are open in it. */
  async function startWork(description = "") {
    const dir = await makeFolder();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    Object.assign(db, { getDbFilePath: () => path.join(dir, "data.db") });
    db.syncProjects([{ id: "nova", name: "Nova", kind: "standard", gitRemoteUrl: null, sources: [] }] as never);
    // The owner reviews this project himself, so nothing else follows the picture.
    db.updateProjectProfile({ projectId: "nova", autonomyMode: "supervised" });
    const { id: taskId } = db.createTask({ projectId: "nova", title: "Improve the settings page", description });
    db.updateTask(taskId, { stage: "doing", activeThreadId: "chat_1" }, "owner");

    const browser = { open: [] as Page[], silent: false, pictures: [] as string[], terminal: "", meanwhile: async () => {} };
    const scopeOf = (args: { hostId: string; instanceId: string; generation: string; threadId: string }) => {
      if (browser.silent) throw new Error("The desktop browser did not answer");
      const { hostId, instanceId, generation, threadId } = args;
      expect([hostId, instanceId, generation]).toEqual(["host_1", "window_1", "7"]);
      return threadId;
    };
    const room = {
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      realtime: { publish: () => undefined },
      sdk: {
        hosts: { list: async () => [{ id: "host_1", name: "PC", platform: "win32", status: "connected" }] },
        experimental_desktopBrowsers: {
          listInstances: async ({ hostId }: { hostId: string }) => ({
            instances: [{ instanceId: "window_1", generation: "7", label: "Desktop", hostId }],
          }),
          listTabs: async (args: never) => {
            const threadId = scopeOf(args);
            return { tabs: browser.open.map((t) => ({ title: "", ...t, threadId, presentation: "tab", profile: "agent", control: null })) };
          },
          captureTab: async (args: never) => {
            scopeOf(args);
            browser.pictures.push((args as Page).tabId);
            await browser.meanwhile();
            return { base64: Buffer.from("jpeg").toString("base64"), mimeType: "image/jpeg", width: 1, height: 1 };
          },
          revealTab: async () => ({ ok: true }),
          releaseControl: async () => ({ ok: true }),
        },
        terminals: {
          list: async () => ({ sessions: [{ id: "term_1", title: "dev server", status: "running" }] }),
          output: async ({ tailBytes }: { tailBytes: number }) => ({
            chunks: [{ seq: 1, dataBase64: Buffer.from(browser.terminal.slice(-tailBytes)).toString("base64") }],
          }),
        },
        threads: {
          send: async () => ({ ok: true }),
          stop: async () => ({ ok: true }),
          update: async () => ({ ok: true }),
          interactions: { list: async () => [] },
        },
      },
    } as never;
    await discoverHostCapabilities(room, { force: true });

    /** The tabs that are photographed when the task goes to review with these pages open. */
    const review = async (...open: Page[]) => {
      browser.open = open;
      browser.pictures = [];
      db.updateTask(taskId, { stage: "review" }, "owner");
      // Nobody judges the work while the owner is inside its session.
      const outcome = ownerHasControl(db, taskId) ? "unchanged" : "owner_review";
      expect(await evaluateAndRouteReviewTask(room, db, taskId)).toEqual({ outcome });
      db.updateTask(taskId, { stage: "doing" }, "owner");
      return browser.pictures;
    };
    /** The owner signs in inside the agent's browser and gives it back with these pages open. */
    const signIn = async (...open: Page[]) => {
      const { id: takeoverId } = await requestAgentTakeoverHandoff(room, db, {
        taskId, kind: "browser_auth", summary: "Sign in to the console", targetUrl: "https://console.example.com/login",
      });
      expect(await review(APP), "while the owner is asked").toEqual([]);
      await markTakeoverHumanActive(room, db, takeoverId);
      expect(await review(APP), "while the owner is in control").toEqual([]);
      browser.open = open;
      expect((await resumeTaskFromTakeover(room, db, { takeoverId })).status).toBe("resumed");
    };
    return { room, db, taskId, browser, review, signIn };
  }

  it("shows the app, not the page that happens to be the first", async () => {
    const { db, taskId, review } = await startWork();
    expect(await review(KEYS, APP)).toEqual(["app"]);
    expect(db.listEvidenceForTask(taskId)[0]!.attachments).toMatchObject([
      { kind: "image", label: "App under test", url: "http://localhost:5173/", caption: "http://localhost:5173/" },
    ]);
  });

  it.each([
    "http://127.0.0.1:3000/a", "http://[::1]:8080/", "http://shop.localhost:3000/", "https://nova-git-main-me.vercel.app/",
    "https://atlas.web.app/", "https://nova.cloudroom.page/", "https://a1b2.ngrok-free.app/",
  ])("shows the app at %s", async (url) => {
    const { review } = await startWork();
    expect(await review(KEYS, { tabId: "it", url })).toEqual(["it"]);
  });

  it("is not taken when no open page belongs to the work", async () => {
    const { db, taskId, review } = await startWork();
    const pages = [
      KEYS.url, "https://vercel.com/me/settings/tokens", "https://localhost.example.com/", "https://web.app/", "about:blank",
      "file:///C:/Users/demo/keys.txt", "https://example.com/?next=http://localhost:3000/", "https://me@evil.example/vercel.app",
    ];
    expect(await review(...pages.map((url, i) => ({ tabId: `tab_${i}`, url })))).toEqual([]);
    expect(await review()).toEqual([]);
    expect(db.listEvidenceForTask(taskId)).toEqual([]);
  });

  it.each([
    ["Compare it with https://game.example.live/shop/ first.", "https://game.example.live/shop/skins?id=7", true],
    ["راجع الصفحة (https://game.example.live/shop)، ثم أصلحها.", "https://game.example.live/shop", true],
    ["Look at **www.example.live**", "https://example.live/any/page", true],
    ["Compare it with https://game.example.live/shop first.", "https://game.example.live/account", false],
    ["Compare it with https://game.example.live/shop first.", "https://game.example.live/shopping-cart", false],
    ["Sign in with Google at example.com", "https://accounts.example.com/", false],
    ["Write to me@example.com", "https://example.com/", false],
    ["See example.com.evil.test and notexample.com", "https://example.com/", false],
  ])("follows the addresses that the task names: %s <- %s", async (description, url, belongs) => {
    const { review } = await startWork(description);
    expect(await review(KEYS, { tabId: "named", url })).toEqual(belongs ? ["named"] : []);
  });

  it("prefers the app to a page that the task only names", async () => {
    const { review } = await startWork("Make it look like https://example.com/");
    expect(await review({ tabId: "named", url: "https://example.com/" }, APP)).toEqual(["app"]);
  });

  it("keeps only the site and the path of an address", async () => {
    const { room, db, taskId, browser, review } = await startWork();
    const secret = "s3cr3t-value-0815";
    const url = `http://me:${secret}@localhost:3000/callback?client_secret=${secret}&state=${secret}#access_token=${secret}&id_token=${secret}`;
    expect(await review({ tabId: "app", url, title: `Signed in with ${TOKEN}` })).toEqual(["app"]);
    const saved = JSON.stringify(db.listEvidenceForTask(taskId));
    expect(saved).toContain('"url":"http://localhost:3000/callback"');
    expect(saved).toContain('"caption":"http://localhost:3000/callback"');
    expect(saved).not.toContain(secret);
    expect(findToken(saved)).toEqual([]);

    // The cut of the shown part falls into the middle of the token.
    browser.terminal = writerFromEnd(1200);
    const resources = await inspectTaskRuntimeResources(room, db, taskId);
    expect(resources.browserTabs).toEqual([
      expect.objectContaining({ tabId: "app", url: "http://localhost:3000/callback" }),
    ]);
    expect(resources.terminals[0]!.tailText).toContain(" word word word");
    expect(JSON.stringify(resources)).not.toContain(secret);
    expect(findToken(resources)).toEqual([]);
  });

  it("starts again after a sign-in when the agent has opened a page of the app", async () => {
    const { review, signIn } = await startWork("Read https://console.example.com/ and show the key status");
    await signIn(KEYS, APP);
    expect(await review(KEYS, APP), "both pages are as the owner left them").toEqual([]);
    expect(await review({ ...KEYS, url: "https://console.example.com/usage" }), "the owner is signed in there").toEqual([]);
    expect(await review(KEYS, { ...APP, url: "http://localhost:5173/settings" })).toEqual(["app"]);
    expect(await review(KEYS, APP, { ...APP, tabId: "new" })).toEqual(["new"]);
  });

  it("is not taken when nobody knows which pages the owner left open, until another chat does the work", async () => {
    const { db, taskId, browser, review, signIn } = await startWork();
    browser.silent = true;
    await signIn(APP);
    browser.silent = false;
    expect(await review(APP, { ...APP, tabId: "new" })).toEqual([]);
    db.updateTask(taskId, { activeThreadId: "chat_2" }, "owner");
    expect(await review(APP)).toEqual(["app"]);
  });

  it("does not hold up the hand-back when Cloudroom does not answer", async () => {
    const { room, db, taskId } = await startWork();
    const { id: takeoverId } = await requestAgentTakeoverHandoff(room, db, { taskId, kind: "browser_auth", summary: "Sign in" });
    (room as { sdk: { hosts: { list: unknown } } }).sdk.hosts.list = () => new Promise(() => undefined);
    vi.useFakeTimers();
    try {
      const handBack = resumeTaskFromTakeover(room, db, { takeoverId });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await handBack).status).toBe("resumed");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, (work: Awaited<ReturnType<typeof startWork>>) => unknown]>([
    ["the owner opens a page of his own in the tab", ({ browser }) => { browser.open = [{ ...KEYS, tabId: "app" }]; }],
    ["the owner is asked to sign in", ({ room, db, taskId }) =>
      requestAgentTakeoverHandoff(room, db, { taskId, kind: "browser_auth", summary: "Sign in" })],
    ["the project is deleted", ({ db }) => db.deleteProjectCascade("nova")],
  ])("is thrown away when %s while it is taken", async (_what, meanwhile) => {
    const work = await startWork();
    work.browser.open = [APP];
    work.browser.meanwhile = async () => void (await meanwhile(work));
    expect(await captureTaskBrowserEvidence(work.room, work.db, { taskId: work.taskId })).toEqual({ ok: false, filePath: null });
    expect(work.browser.pictures).toEqual(["app"]);
    expect(listBrowserPictures(work.db, "nova")).toEqual([]);
  });

});

describe("a project that is deleted for good", () => {
  /** The real server with these projects and their folders. */
  async function startBoard(folders: Record<string, string>) {
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: await makeFolder(),
      sdk: {
        plugins: { list: async () => [] },
        hosts: { list: async () => [{ id: "host_1", name: "PC", platform: "win32", status: "connected" }] },
        experimental_desktopBrowsers: {
          listInstances: async () => ({ instances: [{ instanceId: "window_1", generation: "7", label: "Desktop", hostId: "host_1" }] }),
          listTabs: async () => ({ tabs: [{ tabId: "app", threadId: "chat", url: "http://localhost:3000/", title: "App", presentation: "tab", profile: "agent", control: null }] }),
          captureTab: async () => ({ base64: Buffer.from("jpeg").toString("base64"), mimeType: "image/jpeg", width: 1, height: 1 }),
        },
        projects: {
          list: async () =>
            Object.entries(folders).map(([id, folder]) => ({
              id, name: id, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
              sources: [{ id: `src_${id}`, hostId: "host_1", type: "local_path", path: folder, isDefault: true }],
            })),
          delete: async ({ projectId }: { projectId: string }) => {
            delete folders[projectId];
            return { ok: true };
          },
        },
        threads: { list: async () => [], stop: async () => ({ ok: true }) },
      } as never,
    });
    await plugin(bb);
    const db = new ExecutiveCenterDb(bb.storage.database());
    const rpc = async (name: string, input: unknown) => (await harness.behavior.callRpc(name, input)) as { ok?: boolean; snapshot: BoardSnapshot };
    /** A task whose agent has a browser, and whose report shows these files. */
    const addTask = async (projectId: string, files: string[]) => {
      const title = `Pictures ${Math.random()}`;
      const { id: taskId } = (await byHand(harness).createTask({ projectId, title })).snapshot.tasks.find((t) => t.title === title)!;
      bb.storage.database().prepare("UPDATE tasks SET active_thread_id = 'chat' WHERE id = ?").run(taskId);
      const attachments = files.map((file, i) => ({
        id: `att_${i}`, kind: "image", label: path.basename(file), path: file, url: null, mimeType: "image/png", sizeBytes: 4, caption: "",
      }));
      if (files.length > 0) await rpc("submitEvidence", { taskId, summary: "Screens", attachments });
      expect((await captureTaskBrowserEvidence(bb, db, { taskId })).ok).toBe(true);
      return taskId;
    };
    const data = path.dirname(bb.storage.database().name);
    tempDirs.push(data);
    const stored = async (folder: string) => (await readdir(path.join(data, folder)).catch(() => [])).sort();
    return { harness, rpc, addTask, stored };
  }

  it("takes its pictures and file copies with it, and nothing that belongs to others", async () => {
    const files = { "docs/plan.png": "plan", "docs/notes.md": "notes" };
    const [alpha, beta] = [await makeFolder(files), await makeFolder(files)];
    // The agents' own folders go away one day, so the plugin copies the files they show.
    const work = await makeFolder({ "own.png": "own", "shared.png": "shared", "other.png": "other" });
    const { harness, rpc, addTask, stored } = await startBoard({ alpha, beta });
    try {
      await rpc("getBoardSnapshot", null);
      const kept = await addTask("beta", [path.join(work, "shared.png"), path.join(work, "other.png"), path.join(beta, "docs/plan.png")]);
      const picturesOfBeta = await stored("browser-evidence");
      const copiesOfBeta = await vi.waitFor(async () => {
        const copies = await stored("evidence-cache");
        expect(copies).toHaveLength(2);
        return copies;
      });
      await addTask("alpha", [path.join(work, "own.png"), path.join(work, "shared.png"), path.join(alpha, "docs/plan.png")]);
      await byHand(harness).deleteTask({ id: await addTask("alpha", []) });
      await vi.waitFor(async () => expect(await stored("evidence-cache")).toHaveLength(3));
      expect(await stored("browser-evidence")).toHaveLength(3);

      const { snapshot } = await rpc("deleteCloudroomProject", { projectId: "alpha", confirmName: "alpha" });
      expect(snapshot.projects.map((p) => p.projectId)).toEqual(["beta"]);
      expect(await stored("browser-evidence")).toEqual(picturesOfBeta);
      expect(await stored("evidence-cache")).toEqual(copiesOfBeta);
      expect(snapshot.evidence.filter((e) => e.taskId === kept)).toHaveLength(2);
      expect((await readdir(path.join(alpha, "docs"))).sort()).toEqual(["notes.md", "plan.png"]);
      expect((await readdir(work)).sort()).toEqual(["other.png", "own.png", "shared.png"]);
    } finally {
      await harness.lifecycle.dispose();
    }
  }, 60_000);

  it("takes the pictures of its deleted tasks with it after a merge, and the target keeps the others", async () => {
    const { harness, rpc, addTask, stored } = await startBoard({ alpha: await makeFolder(), beta: await makeFolder() });
    try {
      await rpc("getBoardSnapshot", null);
      const moved = await addTask("alpha", []);
      const pictures = await stored("browser-evidence");
      await byHand(harness).deleteTask({ id: await addTask("alpha", []) });
      expect(await stored("browser-evidence")).toHaveLength(2);
      const { snapshot } = await rpc("mergeCloudroomProjects", {
        sourceProjectIds: ["alpha"], targetProjectId: "beta", afterMergeSourceAction: "delete", confirmSourceNames: { alpha: "alpha" },
      });
      expect(snapshot.projects.map((p) => p.projectId)).toEqual(["beta"]);
      expect(snapshot.tasks.map((t) => t.id)).toEqual([moved]);
      expect(await stored("browser-evidence")).toEqual(pictures);
    } finally {
      await harness.lifecycle.dispose();
    }
  }, 60_000);

  it.each([
    ["delete", []],
    ["hide", ["nova.git"]],
  ] as const)("takes its private safety copies with it after a merge (%s)", async (afterMergeSourceAction, left) => {
    const data = await makeFolder({ "safety/nova.git/HEAD": "ref: refs/heads/main" });
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    Object.assign(db, { getDbFilePath: () => path.join(data, "data.db") });
    db.syncProjects([{ id: "nova", name: "Nova" }, { id: "atlas", name: "Atlas" }]);
    const room = {
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      realtime: { publish: () => undefined },
      sdk: {
        threads: { list: async () => [] },
        projects: { update: async () => ({}), delete: async () => ({ ok: true }) },
      },
    } as never;
    const result = await executeMergeProjects(room, db, {
      sourceProjectIds: ["nova"], targetProjectId: "atlas", afterMergeSourceAction, confirmSourceNames: { nova: "Nova" },
    });
    expect(result.sourceOutcomes[0]!.outcome).toBe(afterMergeSourceAction === "delete" ? "deleted" : "hidden");
    expect(await readdir(path.join(data, "safety"))).toEqual(left);
  });
});
