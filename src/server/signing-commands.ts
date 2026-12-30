/**
 * Whether a command signs an app of this project and does nothing else. The team signs apps itself (SIGNING_RULE), so
 * its manager looks at such a command, not the owner. Everything here is a list of what is allowed: one option, program,
 * name or sign that is not listed, and the command is judged as before, where every signing program is the owner's.
 */
type Tool = {
  does: RegExp;
  /** Options followed by a value, and options that stand alone. */
  takes: RegExp;
  alone: RegExp;
  /** What may stand there without an option. */
  names: RegExp;
};

const PACKAGE = String.raw`\.(?:apk|aab|apks|ipa|exe|msi|msix|appx|dll)$`;
const TOOLS = new Map<string, Tool>([
  ["apksigner", {
    does: /^(?:sign|verify|version|help)$/,
    takes: /^--(?:ks|ks-key-alias|ks-pass|ks-type|key-pass|pass-encoding|key|cert|in|out|min-sdk-version|max-sdk-version|v[1-4]-signing-enabled)$/,
    alone: /^(?:--(?:alignment-preserved|verbose|print-certs|help)|-[vh])$/,
    names: new RegExp(PACKAGE, "i"),
  }],
  ["jarsigner", {
    does: /^-/,
    takes: /^-(?:keystore|storetype|storepass(?::env|:file)?|keypass(?::env|:file)?|sigfile|signedjar|digestalg|sigalg|tsa)$/,
    alone: /^-(?:verify|verbose(?::\w+)?|certs|strict)$/,
    names: /\.(?:apk|aab)$|^\w[\w.-]*$/i,
  }],
  ["signtool", {
    does: /^(?:sign|verify|timestamp)$/i,
    takes: /^[-/](?:f|p|fd|td|tr|t|n|r|i|s|sha1|d|du)$/i,
    alone: /^[-/](?:a|v|q|pa|debug|as|all|sm|tw)$/i,
    names: new RegExp(PACKAGE, "i"),
  }],
  ["keytool", {
    does: /^-(?:genkey|genkeypair|list|printcert)$/,
    takes: /^-(?:keystore|storetype|storepass(?::env|:file)?|keypass(?::env|:file)?|alias|keyalg|keysize|sigalg|validity|dname|jarfile)$/,
    alone: /^-(?:genkey|genkeypair|list|printcert|v|noprompt)$/,
    names: /^$/,
  }],
  ["bundletool", {
    does: /^build-apks$/,
    takes: /^--(?:bundle|output|output-format|ks|ks-key-alias|ks-pass|key-pass|mode|aapt2|device-id|device-spec)$/,
    alone: /^--(?:overwrite|connected-device|local-testing|verbose)$/,
    names: /^$/,
  }],
  ["zipalign", {
    does: /^-|^4$/,
    takes: /^-P$/,
    alone: /^-[cfpvz]+$/,
    names: new RegExp(`^(?:4|16)$|${PACKAGE}`, "i"),
  }],
  ["uber-apk-signer", {
    does: /^-/,
    takes: /^(?:-[ao]|--(?:apks|out|ks|ksAlias|ksPass|ksKeyPass))$/,
    alone: /^--(?:allowResign|overwrite|skipZipAlign|verbose|debug|onlyVerify|version)$/,
    names: /^$/,
  }],
]);
/** Options that name the file to be written: a package, never a key or a script. */
const WRITES = /^(?:--?out(?:put)?|-signedjar|-o)$/;
/** A server only stamps the time on the signature. */
const TIME_SERVER = /^(?:-tsa|[-/]tr?)$/i;

/** Another computer, an address, a folder that is copied to one, what was downloaded, and the files of Windows. */
const ELSEWHERE = /^[\\/]{2}|^[a-z][\w+.-]+:\/\/|[\\/][\\/]|one ?drive|dropbox|google ?drive|icloud|nextcloud|[\\/]downloads?[\\/]|[\\/]windows[\\/]system/i;
/** Stands for a password that lies in the environment. Only an option for passwords may take it. */
const SECRET = "\u0000";

const programOf = (word: string) => word.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");

function signsWith(name: string, args: readonly string[]): boolean {
  const tool = TOOLS.get(name);
  if (!tool || !tool.does.test(args[0] ?? "")) return false;
  const option = name === "signtool" ? /^(?:-|\/[a-z]\w*$)/i : /^-/;
  for (let i = option.test(args[0]!) ? 0 : 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!option.test(arg)) {
      if (!tool.names.test(arg) || ELSEWHERE.test(arg)) return false;
      continue;
    }
    if (tool.alone.test(arg)) continue;
    const [, key = arg, inline] = /^(--?[\w-]+)=(.*)$/s.exec(arg) ?? [];
    if (!tool.takes.test(key)) return false;
    const value = inline ?? args[(i += 1)];
    if (value === undefined || value === "" || option.test(value)) return false;
    if (value.includes(SECRET) && !/pass|^[-/]p$/i.test(key)) return false;
    if (ELSEWHERE.test(value) && !(TIME_SERVER.test(key) && /^https?:\/\/[\w./:-]+$/i.test(value))) return false;
    if (WRITES.test(key) && name !== "uber-apk-signer" && !new RegExp(PACKAGE, "i").test(value)) return false;
  }
  return true;
}

/** "sign:release", "sign-apk.mjs", "build:sign", "android:sign". Not "release-signed" and not "sign-and-release": those may publish. */
const SIGN_NAME_RE =
  /^(?:(?:android|ios|windows|win|mac|desktop|mobile|apk|aab)[-:_])?(?:(?:re)?build(?:[-:_]and)?[-:_])?(?:re-?)?sign(?:ing|ed)?(?:[-:_](?:release|debug|builds?|package|apk|aab|ipa|app|android|ios|windows|win|mac|linux|desktop|mobile|exe|msi|installer|bundle|verify|check|test|all|local|report))*$/i;
const SCRIPT_ARGUMENT_RE = /^(?:--|--?(?:release|debug|apk|aab|android|windows|verbose|v|local|dry-run|all)|[^-].*\.(?:apk|aab|ipa|exe|msi))$/i;
const SIGN_TASK_RE =
  /^(?:signingReport|(?:sign|validateSigning|assemble|bundle|package)(?:Release|Debug|Universal|App|Apk|Aab|Bundle|Phone|Tv|Wear|Android)*)$/;

type Look = {
  /** Whether the usual rules let this command through without any question. */
  isSafe: (words: readonly string[]) => boolean;
  /** Whether the path lies in the project. */
  isInside: (path: string) => boolean;
};

/** A script or a build task of this project that signs and is told nothing else. */
function signsByScript(called: string, prog: string, args: readonly string[], look: Look): boolean {
  const ofProject = (path: string) => !ELSEWHERE.test(path) && !path.split(/[\\/]/).includes("..") && look.isInside(path);
  if (/^gradlew?$/.test(prog)) {
    const tasks = args.filter((a) => !a.startsWith("-")).map((t) => t.replace(/^.*:/, ""));
    return (
      (called === prog || ofProject(called)) &&
      tasks.some((t) => SIGN_TASK_RE.test(t)) &&
      tasks.every((t) => SIGN_TASK_RE.test(t) || look.isSafe(["gradlew", t])) &&
      args.every((a) => !a.startsWith("-") || /^--(?:no-daemon|stacktrace|info|quiet|offline|console=\w+|warning-mode=\w+)$/.test(a))
    );
  }
  let [script = "", ...rest] = args;
  if (/^(?:npm|pnpm|yarn|bun)$/.test(prog)) {
    if (script === "run" || script === "run-script") [script = "", ...rest] = rest;
    else if (prog === "npm") return false;
    if (/[\\/]/.test(script)) return false;
  } else {
    if (/^(?:powershell|pwsh)$/.test(prog)) {
      const file = args.findIndex((a) => /^-file$/i.test(a));
      if (file < 0 || !/^(?:-(?:nologo|noprofile|noninteractive|executionpolicy \w+) ?)*$/i.test(args.slice(0, file).join(" "))) return false;
      [script = "", ...rest] = args.slice(file + 1);
    } else if (!/^(?:node|tsx|ts-node|python|python3|py|bash|sh)$/.test(prog)) {
      if (!/[\\/]/.test(called)) return false;
      [script, rest] = [called, [...args]];
    }
    if (!ofProject(script)) return false;
  }
  const name = script.replace(/^.*[\\/]/, "").replace(/\.(?:[cm]?[jt]s|py|sh|ps1|cmd|bat)$/i, "").replace(/([a-z])([A-Z])/g, "$1-$2");
  return SIGN_NAME_RE.test(name) && rest.every((a) => SCRIPT_ARGUMENT_RE.test(a) && !ELSEWHERE.test(a));
}

/** Whether a key is there may be looked up: SIGNING_RULE asks for that. Only names are listed, nothing is read. */
function looksForKey(prog: string, args: readonly string[]): boolean {
  if (prog === "test") return args.length === 2 && /^-[efs]$/.test(args[0]!) && /\.(?:jks|keystore|pfx|p12)$/i.test(args[1]!);
  return (
    /^(?:ls|dir|get-childitem|gci|test-path|resolve-path)$/.test(prog) &&
    args.some((a) => /\.(?:jks|keystore|pfx|p12)$/i.test(a)) &&
    args.every((a) => !a.startsWith("-") || /^-(?:path|literalpath|filter|include|recurse|force|name|file|l|la|erroraction)$/i.test(a))
  );
}

/** The name of the file says "release", the command only puts it on a device. */
const putsOnDevice = (prog: string, args: readonly string[]) =>
  prog === "adb" && !args.some((a) => ELSEWHERE.test(a)) && /^(?:-[de] |-s [\w.:-]+ )?install(?: -[rdgt]| --no-streaming)* [^-][^\n]*\.apk$/i.test(args.join(" "));

/** What a program is told in its environment: names of a key and its password. "APP_STORE" and "BUILD_TYPE" may mean a release. */
const ENV_NAME_RE =
  /^(?:(?:android|app|my|release|upload)_)*(?:(?:ks|key_?store|store|key|sign(?:ing)?_?key|signing_?store|cert(?:ificate)?|pfx)(?:_?(?:key_?)?(?:alias|file|path|pass(?:word|wd)?|pwd))+|(?:signing_)?(?:key|ks)|(?:ks_|key_?|store_?)?(?:pass(?:word|wd)|pwd))$|^(?:java_home|android_(?:home|sdk_root))$/i;
/** `KS=…; …` stays in the line, unless the name is one that programs read anyway. */
const LINE_NAME_RE =
  /^(?!path$)(?:(?:my|android|app|release|upload|build|signed|unsigned|input|output)_?)*(?:ks|key|key_?store|store|alias|apk|aab|app|in|out|sign(?:er|ed|ing)?|cert|pfx|jks|tools?|sdk|version|build_tools)?(?:_?(?:key|store|alias|file|path|name|pass(?:word|wd)?|pwd|dir))*$/i;
const PASSWORD_NAME_RE = /(?:pass(?:word|wd|phrase)?|_pwd?)$/i;
const KNOWN_FOLDER_RE = /^(?:localappdata|userprofile|home|pwd|java_home|android_home|android_sdk_root)$/i;
/** A value may hold several arguments once it is put in: none of them may be an option. */
const isPlainValue = (value: string) => !/(?:^|\s)[-/]\w*(?:\s|$)|(?:^|\s)--|[$`]/.test(value) && !ELSEWHERE.test(value);

const TOKEN_RE = /[^\S\n]+|(?:"[^"`]*"|'[^']*'|[^\s"'`;&|<>(){}])+|&&|[;&\n]/y;

/** The commands of a line, each as raw words. Null when the line holds anything but words, quotes, `;`, `&&` and a leading `&`. */
function readLine(line: string): string[][] | null {
  const parts: string[][] = [[]];
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < line.length) {
    const token = TOKEN_RE.exec(line)?.[0];
    if (token === undefined) return null;
    if (/^[^\S\n]/.test(token)) continue;
    if (token === ";" || token === "&&" || token === "\n") parts.push([]);
    else if (token === "&" && parts.at(-1)!.length > 0) return null;
    else if (token !== "&") parts.at(-1)!.push(token);
  }
  return parts.filter((p) => p.length > 0);
}

/** Agents run a line in a shell, often by its full path. */
const SHELL_RE =
  /^(?:& )?(?:"?(?:[a-z]:[\\/]{1,2}(?:windows[\\/]{1,2}system32|program files[\\/]{1,2}powershell)[\\/][^"']*[\\/])?(powershell|pwsh|cmd)(?:\.exe)?"?|(?:\/(?:usr\/)?bin\/)?(bash|zsh|sh))((?: [-/]\w+(?: (?:bypass|remotesigned|unrestricted))?)*) (["'])(.+)\4$/is;
const SHELL_OPTIONS = {
  powershell: /^(?: -(?:nologo|noprofile|noninteractive|executionpolicy \w+))* -(?:command|c)$/i,
  cmd: /^(?: \/[ds])* \/c$/i,
  bash: /^ -l?c$/,
};
/** The line a shell is given, or null when it cannot be told apart from the quotes of the outer one. */
function lineInShell(line: string): string | null | undefined {
  const m = SHELL_RE.exec(line);
  if (!m) return undefined;
  const kind = m[2] ? "bash" : m[1]!.toLowerCase() === "cmd" ? "cmd" : "powershell";
  const [quote, inner] = [m[4]!, m[5]!];
  if (!SHELL_OPTIONS[kind].test(m[3]!) || inner.includes(quote)) return null;
  // For cmd a ' is a letter, and inside "…" bash runs `…` and $(…) before the inner shell sees any quotes.
  if (kind === "cmd" && (quote === "'" || /['^%!]/.test(inner))) return null;
  return quote === '"' && /`|\$\(/.test(inner) ? null : inner;
}
/** What is behind the pipe only picks lines of the output. */
const ONLY_FILTERS_RE =
  /(?: \| ?(?:(?:grep|findstr|select-string|sls)(?: (?:-[ivoncE]+|\/i|-pattern|-simplematch))*(?: (?:"[\w.:=][\w .:=|-]*"|'[\w.:=][\w .:=|-]*'|[\w.:=][\w.:=-]*))|(?:tail|head)(?: -(?:n ?)?\d+)?|select-object -(?:first|last) \d+|out-string))+(?=;|&&|\n|$)/gi;

export function onlySignsHere(command: string, look: Look): boolean {
  // PowerShell also takes ‘ and “ for quotes. For cmd a ' is a letter, also where a filter would be left out below.
  if (command.length > 4_000 || /[‘’‚‛“”„]/.test(command)) return false;
  if (/(?:^|[\\/"'& ])cmd(?:\.exe)?["']?(?: \/\w)+ /i.test(command) && /['^%!]/.test(command)) return false;
  const line = command
    .trim()
    .replace(/[ \t][`\\]\r?\n/g, " ")
    .replace(/ 2>&1(?=[ ;\n]|$)/g, "")
    .replace(ONLY_FILTERS_RE, "")
    .replace(/;? ?if \(\$LASTEXITCODE -ne 0\) \{ ?exit (?:\d+|\$LASTEXITCODE);? ?\}/gi, ";");
  const inner = lineInShell(line);
  if (inner !== undefined) return inner !== null && onlySignsHere(inner, look);

  const parts = readLine(line);
  if (!parts) return false;
  const values = new Map<string, string>();
  let known = true;
  const put = (raw: string) =>
    raw
      .replace(/\$(?:env:)?(\w+)|\$\{(?:env:)?(\w+)\}|\$/gi, (_all, a?: string, b?: string) => {
        const name = (a ?? b ?? "").toLowerCase();
        const value =
          values.get(name) ?? (KNOWN_FOLDER_RE.test(name) ? "C:/folder" : PASSWORD_NAME_RE.test(name) ? SECRET : undefined);
        if (value === undefined) known = false;
        return value ?? "";
      })
      .replace(/"([^"]*)"|'([^']*)'/g, (_all, a?: string, b?: string) => a ?? b ?? "");
  const keep = (name: string, raw: string, names: RegExp | null) => {
    const value = put(raw);
    if (!isPlainValue(value) || (names && !names.test(name))) known = false;
    values.set(name.toLowerCase(), value);
  };

  let signs = false;
  for (const words of parts) {
    // `$ks = "…"` and `$env:KS_PASS = "…"` of PowerShell.
    const set = /^\$(env:)?(\w+)$/i.exec(words[0]!);
    if (set && words[1] === "=" && words.length === 3) {
      keep(set[2]!, words[2]!, set[1] ? ENV_NAME_RE : null);
      continue;
    }
    const exports = words[0] === "export";
    if (exports) words.shift();
    // `A=1 B=2` alone, or in front of a program that then reads them.
    const alone = !exports && words.every((w) => /^[a-z_]\w*=/i.test(w));
    for (let m; words.length > 0 && (m = /^(?:\$(env:)?)?([a-z_]\w*)=(.*)$/is.exec(words[0]!)); words.shift()) {
      keep(m[2]!, m[3]!, m[1] ? ENV_NAME_RE : words[0]!.startsWith("$") ? null : alone ? LINE_NAME_RE : ENV_NAME_RE);
    }
    if (words.length === 0) continue;
    const [called = "", ...args] = words.map(put);
    if (!known || ELSEWHERE.test(called)) return false;
    const prog = programOf(called);
    const jar = args.findIndex((a) => !/^-Xm[sx]\d+[mg]$/i.test(a));
    const isJar = prog === "java" && args[jar] === "-jar" && !ELSEWHERE.test(args[jar + 1] ?? "");
    const tool = isJar ? programOf(args[jar + 1] ?? "").replace(/(?:-(?:all|\d[\d.]*))*\.jar$/, "") : prog;
    if (
      signsWith(tool, isJar ? args.slice(jar + 2) : args) ||
      signsByScript(called, prog, args, look) ||
      looksForKey(prog, args) ||
      putsOnDevice(prog, args)
    ) {
      signs = true;
    } else if (words.some((w) => put(w).includes(SECRET))) {
      return false;
    } else if (/^(?:cd|pushd|set-location)$/.test(prog)) {
      if (args.length !== 1 || !look.isInside(args[0]!) || args[0]!.includes("..")) return false;
    } else if (!look.isSafe([called, ...args])) return false;
  }
  return signs && known;
}
