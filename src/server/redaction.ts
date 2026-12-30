const HIDDEN = "[REDACTED]";

/** Tokens that give themselves away by their own shape. */
const TOKEN_SHAPES: ReadonlyArray<readonly [shape: string, label: string]> = [
  [String.raw`github_pat_\w{16,}`, "GH_PAT"],
  [String.raw`gh[pousr]_\w{16,}`, "GH_TOKEN"],
  [String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}\b`, "AWS_KEY"],
  [String.raw`(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}`, "SLACK_TOKEN"],
  [String.raw`(?:[sr]k_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9+/=]{16,})`, "STRIPE_KEY"],
  [String.raw`npm_[A-Za-z0-9]{20,}`, "NPM_TOKEN"],
  [String.raw`pypi-[\w-]{20,}`, "PYPI_TOKEN"],
  [String.raw`hf_[A-Za-z0-9]{20,}`, "HF_TOKEN"],
  [String.raw`(?:AIza[\w-]{20,}|(?:ya29\.|GOCSPX-|1//0|AQ\.A)[\w-]{16,})`, "GOOGLE_KEY"],
  [String.raw`glpat-[\w-]{16,}`, "GITLAB_PAT"],
  [String.raw`gsk_[\w-]{16,}`, "GROQ_KEY"],
  [String.raw`SG\.[\w-]{16,}\.[\w-]{16,}`, "SENDGRID_KEY"],
  [String.raw`shp(?:at|ca|pa|ss)_[A-Fa-f0-9]{16,}`, "SHOPIFY_TOKEN"],
  [String.raw`do[opr]_v1_[a-f0-9]{16,}`, "DIGITALOCEAN_TOKEN"],
  [String.raw`(?:sbp_|sb_secret_)[\w-]{16,}`, "SUPABASE_KEY"],
  // OpenAI and Anthropic; ElevenLabs, Replicate, Notion, xAI, Perplexity, Linear; Figma, Docker, Atlassian.
  [String.raw`(?:sk-[\w-]{16,}|(?:sk_|r8_|ntn_|xai-|pplx-|lin_api_)[A-Za-z0-9]{30,}|(?:figd_|dckr_pat_|ATATT3)[\w=-]{20,})`, "KEY"],
  [String.raw`(?<![\w-]{24})eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}`, "JWT"],
];

/**
 * Secrets that are complete in themselves. Every pattern here and below reads a run of characters once, from its
 * start: a pattern that starts again at each character needs minutes for a long line and stops the server.
 */
const SHAPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // A key block that was cut before its END line is secret to the end of the text.
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|(?=(?:\\[nr]|[\s>|+"'])*(?:[A-Za-z0-9+/]{16}|(?:Proc-Type|Version|Comment): ))[\s\S]*)/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
  [
    /((?:hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks|webhook\.office\.com\/webhookb2|hooks\.zapier\.com\/hooks)\/)(?!\[REDACTED)[^\s"'<>)]+/g,
    `$1${HIDDEN}`,
  ],
  [/:\/\/[^:@\s/"'<>]*:(?!\$\{)[^\s/"'<>]+@/g, `://${HIDDEN}:${HIDDEN}@`],
  // The second way in: a token right after an escaped line break, as in "failed\nghp_...".
  ...TOKEN_SHAPES.map(
    ([shape, label]) => [new RegExp(String.raw`(?:\b|(?<=\\[nrt]))${shape}`, "g"), `[REDACTED_${label}]`] as const,
  ),
  [/(?<!\d)\d{8,10}:[\w-]{35}(?![\w-])/g, "[REDACTED_TELEGRAM_TOKEN]"],
  [/\bBearer\s+[\w.~+/=-]{16,}/gi, `Bearer ${HIDDEN}`],
  [/(\bauthorization\\*["']?\s*[:=]\s*\\*["']?(?:basic|token)\s+)(?![$[{<]|(?:required|missing|invalid|expired|authentication)\b)[^\s"'\\]{8,}/gi, `$1${HIDDEN}`],
  // A login typed into a command.
  [/(\bsshpass\s+-p\s*["']?|\bcurl\s(?:(?!\bcurl\s|&&)[^\r\n;|])*?\s(?:-u|--user)[ =]\s*["']?[^\s:"']+:)(?![$%<{[])[^\s"']+/g, `$1${HIDDEN}`],
];

const COOKIE_NAME = String.raw`[\w.!#%&*+^|~-]+=(?![=>])`;
const QUOTE = String.raw`(?<!\\)\\*["'\x60]`;
/** The cookies on a line, or in a list as Node prints headers: `'set-cookie': [ 'sid=...; HttpOnly', ... ]`. */
const COOKIES = new RegExp(
  String.raw`((?:set-)?cookie(?:\\*["']?\s*[:=]|${QUOTE}\s*,)\s*(?:\[\s*)?(?:${QUOTE})?)(?=${COOKIE_NAME})` +
    String.raw`((?:[^\r\n"'\x60\\]|\\+(?!["'\x60\\])|(?<==)"[^"\s;]*"|${QUOTE}\s*,\s*${QUOTE}(?=${COOKIE_NAME}))+)`,
  "gi",
);
const NEXT_COOKIE = new RegExp(String.raw`(${QUOTE}\s*,\s*${QUOTE})`);
/** Where and how long a cookie is valid, and how it is protected. */
const COOKIE_SETTING =
  /^\s*(?:path=[\w/.-]*|domain=[\w.-]+|max-age=\d+|expires=[\w ,:-]{1,40}|samesite=\w+|secure|httponly|partitioned)\s*$/i;

const KEY_WORD =
  "pass(?:word|wd|phrase|code|in|out)|" +
  "(?<=(?:db|sql|smtp|mail|user|admin|root|ftp|ssh|redis|auth)_|(?:(?<!re)store|key|alias|(?<![a-z])ks)[_-]?)pass|" +
  // `user: ..., pass: ...`; alone, "pass" counts tests.
  String.raw`pass(?<=\buser\\?["']?\s?[:=][^\n]{0,80}(?:\n[ \t]{0,20})?\\?["']?pass)|pwd|secret|token|cookie|` +
  "(?:api|access|secret|signing|encryption|master|account|auth|subscription)[ _-]?key|private[ _-]?key(?:[ _-]?id)?";
/** "Password for the test server: ..." or "Password (admin): ..." */
const FOR_WHAT = String.raw`(?:(?<=word|wd|phrase|code|key)(?: (?:for|of) [^\n:=]{1,40}?| \([^()\n]{1,40}\)))?(?<!\b[a-z]|\bhttps?)`;
// Up to 40 characters may name the service: "كلمة مرور قاعدة البيانات: ...". The colon of `C:\` or `https://` does not count.
const ARABIC_KEY_WORD =
  String.raw`(?:كلم[ةه] (?:ال)?(?:مرور|سر(?:ية|ك|كم|ه|ها|ي|نا)?(?![\u0621-\u064a]))|باسو?ورد|الرقم السري|رمز (?:ال)?(?:مرور|دخول|وصول|سري)|مفتاح (?:الـ? ?)?(?:API|سري|خاص|وصول)|توكن(?![\u0621-\u064a]))` +
  String.raw`[^\n:=]{0,40}?(?<!\b[a-z]|\bhttps?)`;
const VALUE = String.raw`(?<quote>\\*["'\x60])?(?:(?<quoted>(?:(?!\k<quote>)(?:\\.|[^\\\r\n]))+)|(?<bare>[^\s"'\x60,;«»“”،]+))`;

/** A name such as `password`, what connects it to its value, and the value. */
const NAMED_VALUES: readonly RegExp[] = [
  new RegExp(String.raw`[?&#](?<name>[\w.%-]*(?:token|secret|password|passwd|pwd|api[_-]?key|signature)|sig)(?<sep>=)(?<bare>[^&#\s"'\x60<>\\)]+)`, "gi"),
  // `--password ...`, and `storePassword '...'` in a Gradle file.
  new RegExp(String.raw`(?:(?<![\w-])--?[\w-]*?|(?<=\b(?:store|key))(?=Password\s+["']))(?<name>${KEY_WORD})(?<sep>[ \t]+)${VALUE}`, "gi"),
  // The environment of a server, as Google Cloud and Kubernetes print it.
  new RegExp(String.raw`\b(?:name|key)\\?["']?:\s*\\?["']?(?<name>[A-Z\d_]*(?:PASS|PASSWORD|SECRET|TOKEN|(?:API|ACCESS|SECRET|PRIVATE|SIGNING|ENCRYPTION|AUTH)_?KEY))(?<sep>\\?["']?,?\s*\\?["']?value\\?["']?:\s*)${VALUE}`, "g"),
  new RegExp(
    String.raw`(?<name>(?:${KEY_WORD})(?:_?\d{1,2}|_(?:base|live|test|prod|dev))?${FOR_WHAT}|${ARABIC_KEY_WORD})` +
      // The stars are Markdown: `**Password:** ...`.
      String.raw`(?<sep>\\*["'\x60]?\]?\*{0,2}\s*(?:(?<=["']\s*)=>|:=|:(?!:)\*{0,2}|=(?![=>]))[\s\u200e\u200f«“]*|\s+(?:is|هي|هو)\s+[«“]?)${VALUE}`,
    "gi",
  ),
];

const ONE_TIME_CODE =
  /((?:(?:verification|security|confirmation|authentication|login|sign-?in|one[- ]time|2fa|sms)[ _-]?(?:code|pin|passcode)|\botp|(?:رمز|كود) (?:ال)?(?:تحقق|تفعيل|تأكيد|أمان))[^\n:=\d]{0,40}?(?:[:=]|\s(?:is|هو|هي)\s)\s*\\*["']?)\d(?:[ -]?\d){3,9}(?!\w)/gi;

// What stands after such a name without being a secret.
const PLACEHOLDER = /^(?:\[REDACTED|(?:env|file):|--[a-z]|[*•.x]{3,}$|<[^<>]*>$|\{+[^{}]*\}+$|\$[({]|\$[A-Za-z_][\w:]*$|%\w+%$|your[ _-])|\$\{/i;
const PLAIN_WORD =
  /^(?:true|false|null|nil|none|undefined|string|number|boolean|object|array|unknown|function|required|optional|missing|invalid|incorrect|expired|password|passwd|secret|token|cookie|default|value|argument|parameter)(?:\||[\])}?!.:]*$)/i;
const NUMBERS = /^v?\d+(?:[.:T-]\d+)+(?:Z|[-+][\w.]+)?$|^(?:[\dA-F]{2}:){5,}[\dA-F]{2}$/; // version, date, time, range, fingerprint
const ALGORITHM = /^(?:aes|rsa|sha|md|hmac|argon|pbkdf|bip)-?\d{1,4}(?:id?)?(?:-[a-z]+)*$/i;
const PATH_FROM_ROOT = /^(?:\.{1,2}|~|[A-Za-z]:)[\\/]|^(?:\/[a-z_][a-z0-9_.-]*){2,}$/;
const FILE_IN_FOLDER = /^[^\s()]*[\\/][^\s()\\/]*\.[A-Za-z]{1,4}(?::\d+)*$/;
const CODE = /^(?:[[({<]|[A-Za-z_$][\w$]*(?:[?!]?\.#?[A-Za-z_$][\w$]*)*[?!]?[[({<]|[A-Za-z_$]+\d{0,2}(?:[?!]?\.#?[A-Za-z_$]+\d{0,2})+\W*$)|:$/;
const SECRET_WORD = /pass|pwd|token|secret|key|code|cookie|auth|character/i;

/** Another name in code, such as `currentToken` or `db_password`. */
function isName(value: string): boolean {
  return /^[A-Za-z_$]+\W*$/.test(value) && /[a-z][A-Z]|_/.test(value) && SECRET_WORD.test(value);
}

/** A sentence in quotes, such as "Enter your password". */
function isLabel(value: string): boolean {
  return /\s/.test(value) && (/^[A-Z][a-z]+ \D*$/.test(value) || SECRET_WORD.test(value));
}

function isSecretValue(name: string, sep: string, quoted: boolean, given: string): boolean {
  if (given.length > 300) return true;
  // `--ks-pass pass:...`
  const value = given.replace(/^pass:/, "");
  if (PLACEHOLDER.test(value) || NUMBERS.test(value) || PATH_FROM_ROOT.test(value)) return false;
  // `PWD=/c/Users/owner` is the current folder.
  if (/^pwd$/i.test(name) && value.startsWith("/")) return false;
  // The quote was the end of a text, as in `grep "password: " file.ts`.
  if (quoted && /^\s/.test(value)) return false;
  if (/cookie|token/i.test(name) && COOKIE_SETTING.test(value)) return false;
  // "Token budget: 50000000" counts tokens, "user: Nova, pass: 45/45" counts tests.
  if (!quoted && sep !== "=" && /^\d[\d./%]*\W*$/.test(value) && /token|توكن|^pass$/i.test(name)) return false;
  const envLine = sep === "=" && name === name.toUpperCase();
  if (!envLine) {
    if (PLAIN_WORD.test(value) || ALGORITHM.test(value) || FILE_IN_FOLDER.test(value) || /[\u0600-\u06ff]/.test(value)) return false;
    if (quoted ? isLabel(value) : CODE.test(value) || (sep !== "=" && isName(value))) return false;
  }
  const hasDigit = /\d/.test(value);
  const isPassword = /pass|pwd|مرور|سر|باس/i.test(name);
  // In a sentence only a digit tells a secret from the next word: "the password is required".
  if (/(?:is|هي|هو)\s/.test(sep) || sep.includes("\n") || (name.includes(" ") && (!isPassword || /^\w+ /.test(name)))) {
    return hasDigit && value.length >= (isPassword ? 4 : 8);
  }
  if (value.length >= 8) return true;
  if (value.length < 4) return false;
  return isPassword ? hasDigit || quoted || sep === "=" || /[\u0600-\u06ff]/.test(name) : hasDigit && (quoted || envLine);
}

function hideNamedValues(text: string, pattern: RegExp): string {
  let out = "";
  let done = 0;
  pattern.lastIndex = 0;
  for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
    const { name = "", sep = "", quoted, bare } = found.groups ?? {};
    const value = quoted ?? bare ?? "";
    const valueStart = pattern.lastIndex - value.length;
    if (isSecretValue(name, sep, quoted !== undefined, value)) {
      out += text.slice(done, valueStart) + HIDDEN;
      done = pattern.lastIndex;
    } else {
      // Go on inside the value: it can hold the next name, as in `secret:\n  password: ...`.
      pattern.lastIndex = valueStart;
    }
  }
  return out + text.slice(done);
}

/** Every name on the line can be the sign-in, so only the settings stay, and `sid=;`, which ends a sign-in. */
function hideCookies(_all: string, start: string, cookies: string): string {
  const isCode = cookies.includes("${");
  const isOpen = (part: string) =>
    COOKIE_SETTING.test(part) || /^(?:[^=]+=)?$/.test(part) || (isCode && (part.includes("${") || part.length < 20));
  const shown = cookies.split(NEXT_COOKIE).map((cookie, i) => {
    const parts = cookie.split(";").map((part) => part.trim());
    // Every second piece is what stands between two cookies.
    if (i % 2 === 1 || parts.every(isOpen)) return cookie;
    return [HIDDEN, ...parts.filter((part) => part && isOpen(part))].join("; ");
  });
  return start + shown.join("");
}

/** `Basic` is also an ordinary word: only a value that decodes to `name:password` is a login. */
function hideBasicLogin(match: string, encoded: string): string {
  const login = Buffer.from(encoded, "base64").toString("latin1");
  return login.includes(":") && !/[\x00-\x1f\x7f]/.test(login) ? `Basic ${HIDDEN}` : match;
}

/**
 * Hides keys, tokens, private keys, passwords, sign-in cookies and one-time codes in free text, English or Arabic.
 * Commit ids, versions, order numbers, file paths and code stay as they are.
 * Shared across server memory, terminal tails, verification receipts, DB storage, and errors.
 */
export function redactSensitiveText(text: string): string {
  if (!text) return "";
  let out = text;
  for (const [pattern, replacement] of SHAPE_RULES) out = out.replace(pattern, replacement);
  out = out.replace(COOKIES, hideCookies);
  out = out.replace(/\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})/gi, hideBasicLogin);
  for (const pattern of NAMED_VALUES) out = hideNamedValues(out, pattern);
  return out.replace(ONE_TIME_CODE, `$1${HIDDEN}`);
}

/** Fields that open or run something: one changed letter breaks them. */
const MACHINE_FIELD = /^(?:id|path|url|branchName)$|(?:Id|Ids|Path|Paths|Url|Files|Ref|Sha|Branch)$/;

/** An address opens without the login inside it. Over SSH it needs the user name, but no password. */
function withoutLogin(address: string): string {
  return address.replace(/^(\s*[a-z][a-z\d+.-]*:\/\/)([^/?#\s]*)@/i, (_all, start: string, login: string) =>
    /ssh/i.test(start) ? `${start}${login.split(":")[0]}@` : start,
  );
}

function cleanField(value: unknown, key: string, isAnswer: boolean): unknown {
  if (typeof value === "string") {
    if (/^url$|Url$/.test(key) && !isAnswer) return withoutLogin(value);
    if (MACHINE_FIELD.test(key) && !isAnswer) return value;
    // In a drawing only the words between the markup: a password field drawn with dots must still close its tag.
    if (key === "previewSvg") return value.replace(/[^<>"']+/g, redactSensitiveText);
    const clean = redactSensitiveText(value);
    // The name of an answered form field can be what tells that the answer is a password.
    return isAnswer && redactSensitiveText(`${key}=${clean}`) !== `${key}=${clean}` ? HIDDEN : clean;
  }
  if (Array.isArray(value)) return value.map((item) => cleanField(item, key, isAnswer));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [
      name,
      // Agents choose the field names of a form, so a name says nothing about what the owner typed.
      cleanField(field, name, isAnswer || name === "formValues" || name === "parameters"),
    ]),
  );
}

/**
 * Hides secrets in every text of a record, at any depth. Call it on what comes in, before the text is cut to
 * its length, stored, sent or published. Ids, paths, links, numbers and flags stay as they are.
 */
export function cleanFreeText<T>(value: T): T {
  return cleanField(value, "", false) as T;
}

/**
 * Hides secrets in the error of a handler that fails: the caller sees its text, and Cloudroom writes it into
 * the log file by itself.
 */
export function withCleanErrors<Args extends unknown[], Answer>(
  run: (...args: Args) => Answer | Promise<Answer>,
): (...args: Args) => Promise<Answer> {
  return async (...args) => {
    try {
      return await run(...args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const clean = redactSensitiveText(message);
      throw clean === message ? err : new Error(clean);
    }
  };
}

/** The text of an error, short and without secrets, for the log. */
export function redactError(err: unknown): string {
  return redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 260);
}
