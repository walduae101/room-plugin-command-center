import os from "node:os";
import type { ConfirmedMatter } from "../shared/governance-policy";
import { findOwnerGate, isStagingOrPreviewDeploy } from "../shared/owner-gates";
import { onlySignsHere } from "./signing-commands";

/**
 * Judges what an agent's provider asks permission for. Only what is known to be harmless counts as
 * safe: a command that cannot be read for sure, or is not in the lists below, is never approved
 * without somebody looking at it.
 */
export type ApprovalVerdict =
  /** Reading, building, testing, editing inside the project, local Git. */
  | "safe"
  /** Reaches a test or preview environment only. */
  | "staging"
  /** Not known: the Project GM decides. */
  | "ask_gm"
  /** Spends, releases, signs, changes accounts or deletes outside the project. */
  | "owner";

export type ApprovalContext = {
  /** Folders the agent may work in: the project and its own worktree. */
  roots: readonly string[];
  cwd?: string | null;
  /** The provider of the agent that asks. */
  providerId?: string;
};

const SEVERITY: Record<ApprovalVerdict, number> = { safe: 0, staging: 1, ask_gm: 2, owner: 3 };

function worst(verdicts: readonly ApprovalVerdict[]): ApprovalVerdict {
  return verdicts.reduce<ApprovalVerdict>((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), "safe");
}

/* ── Reading a command line ─────────────────────────────────────────────── */

type Part = { words: string[]; writes: string[] };

/** Text blocks without expansion ("<<'EOF'") are data, for a commit message or a new file. */
function dropTextBlocks(line: string): string {
  const block = String.raw`<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2(?=\s|\)|$)`;
  const plainText = (quoted: string, body: string) => Boolean(quoted) || !/[`$]/.test(body);
  return line
    .replace(new RegExp(String.raw`\$\(\s*cat\s+${block}\s*\)`, "g"), (all, quoted, _name, _rest, body) =>
      plainText(quoted, body) ? "text" : all,
    )
    .replace(new RegExp(block, "g"), (all, quoted, _name, rest, body) =>
      plainText(quoted, body) ? rest : all,
    );
}

/** The single commands of a line, or null when a shell could make something else of it. */
function splitCommand(line: string): Part[] | null {
  const parts: Part[] = [];
  let words: string[] = [];
  let writes: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  let toFile = false;
  const endWord = () => {
    if (!started) return;
    (toFile ? writes : words).push(word);
    word = "";
    started = false;
    toFile = false;
  };
  const endPart = () => {
    endWord();
    if (words.length > 0 || writes.length > 0) parts.push({ words, writes });
    words = [];
    writes = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const next = line[i + 1] ?? "";
    if (quote) {
      if (c === quote) quote = "";
      else if (quote === '"' && (c === "`" || (c === "$" && /[\w({]/.test(next)))) return null;
      else if (quote === '"' && c === "\\" && /["\\$`]/.test(next)) {
        word += next;
        i++;
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "`" || (c === "$" && /[\w({'"]/.test(next)) || "(){}".includes(c)) {
      return null;
    } else if (c === "\\" && /[\s"'\\&|;<>]/.test(next)) {
      if (next !== "\n") {
        word += next;
        started = true;
      }
      i++;
    } else if (c === "\n" || c === ";") {
      endPart();
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "|" || (c === "&" && next !== ">")) {
      if (next === c || (c === "|" && next === "&")) i++;
      endPart();
    } else if (c === ">" || c === "&") {
      if (c === "&") i++;
      else if (/^\d$/.test(word)) {
        word = "";
        started = false;
      }
      endWord();
      if (line[i + 1] === ">") i++;
      const stream = /^&(?:\d|-)/.exec(line.slice(i + 1));
      if (stream) i += stream[0].length;
      else toFile = true;
    } else if (c === "<") {
      if (next === "<" || next === "(") return null;
      endWord();
    } else if (c === "#" && !started) {
      while (i + 1 < line.length && line[i + 1] !== "\n") i++;
    } else {
      word += c;
      started = true;
    }
  }
  if (toFile && !started) return null;
  endPart();
  return quote ? null : parts;
}

/* ── Folders and files ──────────────────────────────────────────────────── */

function normalizePath(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/").replace(/^\/([a-z])(?=\/|$)/i, "$1:");
  const drive = /^[a-z]:/i.exec(slashed)?.[0] ?? "";
  const rest = slashed.slice(drive.length);
  const segments: string[] = [];
  for (const s of rest.split("/")) {
    if (!s || s === ".") continue;
    if (s === ".." && segments.length > 0 && segments.at(-1) !== "..") segments.pop();
    else segments.push(s);
  }
  return `${drive}${drive || rest.startsWith("/") ? "/" : ""}${segments.join("/")}`.toLowerCase();
}

const isAbsolute = (normalized: string) => /^(?:[a-z]:)?\//.test(normalized);

/** Where a path leads; `root` is a whole work folder. */
function placeOf(path: string, ctx: ApprovalContext): "inside" | "root" | "outside" {
  if (/^~|%/.test(path)) return "outside";
  const roots = ctx.roots.map(normalizePath);
  let own = normalizePath(path);
  if (!isAbsolute(own) && ctx.cwd && roots.length > 0) own = normalizePath(`${ctx.cwd}/${path}`);
  const everything = /^\.?[\\/]?\*?$/.test(path.trim());
  if (!isAbsolute(own)) return /^\.\.(?:\/|$)/.test(own) ? "outside" : own === "" || everything ? "root" : "inside";
  if (roots.includes(own)) return "root";
  return roots.some((root) => own.startsWith(`${root}/`)) ? (everything ? "root" : "inside") : "outside";
}

/** Keys and sign-ins. Nobody but the owner gives an agent access to them. */
const KEY_FILE_RE =
  /(?:^|[\\/=:])(?:\.ssh|\.aws|\.gnupg|\.azure|\.netrc|\.pypirc|authorized_keys|id_(?:rsa|ed25519|ecdsa)|service-?account[\w.-]*\.json)(?:[\\/]|$)|\.kube[\\/]config$|\.(?:keystore|jks|p12|pfx|p8|mobileprovision|ppk)$/i;
/** Files that change what other programs do, or hold values an agent should not read. */
const SENSITIVE_FILE_RE =
  /(?:^|[\\/=:])(?:\.env(?!\.(?:example|sample|template)$)(?:\.[\w.-]+)?|\.npmrc|\.bashrc|\.zshrc|\.profile|\.bash_profile|mcp_config\.json|credentials(?:\.json)?)$|(?:^|[\\/])\.git(?:[\\/]|$)|\.vscode[\\/]tasks\.json$|\.(?:pem|key)$/i;

function judgeFiles(
  paths: readonly string[],
  ctx: ApprovalContext,
  use: "read" | "write",
): ApprovalVerdict {
  return worst(
    paths.map((p) => {
      if (KEY_FILE_RE.test(p)) return "owner";
      if (SENSITIVE_FILE_RE.test(p)) return "ask_gm";
      const place = placeOf(p, ctx);
      return place === "outside" || (use === "write" && place === "root") ? "ask_gm" : "safe";
    }),
  );
}

/* ── Known programs ─────────────────────────────────────────────────────── */

const set = (names: string) => new Set(names.split(" "));

const READ_ONLY = set(
  "ls dir cat type head tail wc grep egrep fgrep rg findstr tree stat file du df pwd echo printf which where date uname jq uniq cut tr diff cmp comm basename dirname realpath readlink sha256sum sha1sum md5sum cksum nl column true false test sleep sort get-content gc get-childitem gci select-string sls test-path resolve-path get-item measure-object select-object sort-object format-table format-list out-string get-location get-date write-output write-host get-filehash split-path join-path",
);
/** Their plain arguments are text, or the first one is (a search pattern, a filter). */
const ONLY_TEXT = set("echo printf tr date sleep which where write-output write-host basename dirname");
const PATTERN_FIRST = set("grep egrep fgrep rg findstr select-string sls jq sed awk");
const WRITES_FILES = set(
  "mkdir md touch cp copy mv move ren rename new-item ni copy-item move-item rename-item tee set-content add-content out-file",
);
const REMOVES_FILES = set("rm rmdir rd del erase unlink remove-item ri rimraf shred");
/** Folders that a build or an install makes again. */
const REGENERATED_RE =
  /(?:^|[\\/])(?:node_modules|dist|build|out|target|coverage|\.next|\.nuxt|\.turbo|\.cache|\.vite|\.parcel-cache|\.dart_tool|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|test-results|playwright-report|storybook-static)[\\/]?$/i;

const ANY = /^/;
/** Build and test programs, with what their plain arguments may be. */
const CHECK_TOOLS = new Map<string, RegExp>([
  ...[..."tsc vue-tsc svelte-check vitest jest mocha ava c8 nyc eslint prettier stylelint oxlint knip cspell rollup esbuild tsup pytest mypy ruff black isort flake8 pylint pyright tox ctest phpunit phpstan rspec rubocop".split(" ")].map(
    (name) => [name, ANY] as const,
  ),
  ["webpack", /^(?!serve)/],
  ["biome", /^(?:check|lint|format|ci)\b/],
  ["vite", /^(?:$|build\b|optimize\b)/],
  ["next", /^(?:build|lint|typegen|dev|start)\b/],
  ["astro", /^(?:build|check|sync|dev)\b/],
  ["nuxt", /^(?:build|typecheck|prepare|dev)\b/],
  ["playwright", /^test\b/],
  ["cypress", /^(?:run|verify)\b/],
  ["storybook", /^(?:build|dev)\b/],
  ["prisma", /^(?:generate|format|validate)\b/],
  ["turbo", /^(?:run )?(?:build|test|lint|typecheck|check)\b/],
  ["nx", /^(?:build|test|lint|typecheck)\b/],
  ["coverage", /^(?:run|report|html|xml)\b/],
  ["cargo", /^(?:build|check|test|nextest|clippy|fmt|doc|bench|tree|metadata|fetch|clean)\b/],
  ["go", /^(?:build|test|vet|fmt|list|version|env|doc|mod (?:tidy|download|verify|graph))\b/],
  ["dotnet", /^(?:build|test|restore|format|clean)\b/],
  ["flutter", /^(?:test|analyze|build|pub get|clean|gen-l10n|doctor)\b/],
  ["dart", /^(?:analyze|test|format|fix|pub get)\b/],
  ["swift", /^(?:build|test|package resolve)\b/],
  ["xcodebuild", /^(?!.*archive)/],
  ["mvn", /^(?:(?:clean|compile|test|package|verify|validate|dependency:tree)(?:\s|$))+$/],
  ["deno", /^(?:test|check|lint|fmt|info|doc)\b/],
  ["composer", /^(?:install|validate|dump-autoload)$/],
  ["poetry", /^(?:install|check|lock)$/],
  ["pdm", /^(?:install|lock)$/],
  ["uv", /^(?:sync|lock)$/],
  ["pod", /^install$/],
  ["bundle", /^install$/],
]);

const GRADLE_TASK_RE =
  /^:?(?:[\w-]+:)*(?:build|check|clean|jar|classes|testclasses|dependencies|tasks|assemble\w*debug|bundledebug|test\w*|lint\w*|compile\w*|ktlint\w*|detekt|spotless\w*|connected\w*androidtest)$/i;
/** Names of package scripts, make targets and script files that build or check something. */
const CHECK_NAME_RE =
  /(?:^|[:._/\\-])(?:tests?|unit|e2e|specs?|qa|smoke|build|compile|bundle|dist|pack|lint|typecheck|type-check|types|tsc|checks?|verify|validate|audit|format|fmt|prettier|eslint|stylelint|coverage|bench|benchmark|ci|generate|codegen|typegen|gen|status|dev|start|serve|watch|storybook)(?=[:._/\\-]|$)/i;
/** Names of things that reach the public, cost money or need a key. A release candidate does not yet. */
const RELEASE_NAME_RE =
  /(?:^|[^a-z])(?:deploy(?:ment|ed)?|releases?(?![-_ .]?(?:candidates?|readiness|ready|notes?|guard|checks?|audit|plan)(?![a-z]))|publish(?:ed|es)?|ship|submit|upload|promote|roll-?out|go-?live|notari[sz]e|distribute|sign(?:ing)?|pay(?:ment)?|purchase|buy|billing)(?![a-z])/i;
const PRODUCTION_RE = /(?:^|[^a-z])(?:prod|production|live|main|master)(?![a-z])/i;
const ONLY_LOOKS_RE = /(?:^|\s)--?(?:verify|check|dry-?run|help|list|status|version|validate)(?=\s|=|$)/i;

/** Programs that reach servers, stores, accounts or keys. What they do is the owner's unless known. */
const OUTSIDE_TOOLS = set(
  "vercel netlify firebase wrangler fly flyctl railway render heroku surge gh-pages now eas expo fastlane supply pilot deliver xcrun altool notarytool codesign jarsigner apksigner keytool signtool security gpg serverless sls sst cdk terraform tofu pulumi ansible ansible-playbook kubectl helm supabase gcloud gsutil bq aws az doctl oci ibmcloud stripe paypal twilio shopify amplify sam copilot gh glab ssh scp sftp twine vsce ovsx clasp net dscl passwd useradd usermod userdel adduser new-localuser set-localuser mkfs diskpart format dd reg bcdedit",
);
/** Of these, a target that is only for testing is a staging deploy. */
const DEPLOY_TOOLS = set(
  "vercel netlify firebase wrangler fly flyctl railway render surge gh-pages now eas expo serverless sls sst kubectl helm supabase",
);
/** What only shows something, works on this computer or can be repeated. */
const OUTSIDE_LOOKS_RE =
  /^(?:(?:hosting|functions|db|run|compute|container|services?|sql|storage|s3|vm|issue|repo|release|workflow|projects?|apps?|config|gen|migration)[:\s]+)*(?:build|dev|serve|start|status|list|ls|logs?|get|describe|show|view|inspect|info|version|help|plan|validate|fmt|diff|template|lint|tests?|whoami|emulators\S*|output|doctor|synth|types|new|current|top|explain|simctl)(?![\w-])/i;
/** Never a matter of a test environment: accounts, money, keys, and taking things away. */
const ACCOUNT_OR_REMOVAL_RE =
  /(?:^|[^a-z])(?:iam|roles?|policy|billing|budgets?|delete|destroy|remove|rm|drop|purge|unpublish|deprecate|login|logout|tokens?|secrets?|credentials?|domains?|certs?|certificates?|teams?|users?|members?|owner|organizations?|accounts?|payment\w*|subscriptions?|invoices?|buy|purchase|transfer|submit|stapler|altool|notarytool)(?![a-z])/i;

const REGISTRY_ACCOUNT_RE =
  /^(?:npm )?(?:publish|unpublish|deprecate|dist-tags?|owner|access|token|login|adduser|logout|profile|team|org|hook)\b/;

/* ── Rules per program ──────────────────────────────────────────────────── */

const plain = (args: readonly string[]) => args.filter((a) => !a.startsWith("-"));
const has = (args: readonly string[], re: RegExp) => args.some((a) => re.test(a));

/** What a command that is not on the safe list reaches, by the names in it. */
function judgeUnknown(text: string): ApprovalVerdict {
  // The folder a script lies in says nothing: "ops/release/test_package.py" is a test.
  const names = text.replace(/[^\s"'=]*[\\/](?=[^\\/\s])/g, "").replace(/([a-z])([A-Z])/g, "$1 $2");
  const releases = RELEASE_NAME_RE.test(names);
  if (releases && ONLY_LOOKS_RE.test(text)) return "ask_gm";
  if (!releases && findOwnerGate(names, "report") === "none") return "ask_gm";
  return isStagingOrPreviewDeploy(text) && !PRODUCTION_RE.test(text) && !ACCOUNT_OR_REMOVAL_RE.test(text)
    ? "staging"
    : "owner";
}

function judgeOutsideTool(prog: string, args: readonly string[]): ApprovalVerdict {
  const words = plain(args).join(" ");
  const text = args.join(" ");
  if (prog === "gh" || prog === "glab") {
    if (/^(?:pr|mr|issue) /.test(words) && !/ (?:merge|delete)\b/.test(words)) return "ask_gm";
  }
  if (ACCOUNT_OR_REMOVAL_RE.test(text) || PRODUCTION_RE.test(text)) return "owner";
  if (OUTSIDE_LOOKS_RE.test(words)) return "ask_gm";
  if (!DEPLOY_TOOLS.has(prog)) return "owner";
  // Without --prod these two put up a private preview.
  const preview = (prog === "vercel" && /^(?:deploy)?$/.test(words)) || (prog === "netlify" && words === "deploy");
  return preview || isStagingOrPreviewDeploy(text) ? "staging" : "owner";
}

const GIT_READS = set(
  "status diff log show blame rev-parse ls-files ls-tree describe shortlog rev-list merge-base merge-tree cat-file grep reflog check-ignore for-each-ref show-ref version help cherry count-objects",
);
const GIT_CHANGES = set(
  "add mv rm switch checkout fetch pull merge rebase cherry-pick revert init apply am branch tag reset notes",
);
/** Runs another program, signs, or throws work away. */
const GIT_RISKY_OPTION =
  /^(?:--(?:exec|upload-pack|receive-pack|force|force-with-lease|hard|merge|keep|discard-changes|delete|sign|gpg-sign|edit-description)(?:=|$)|-[a-zA-Z]*[fDdSx][a-zA-Z]*$)/;

function judgeGit(args: readonly string[], ctx: ApprovalContext): ApprovalVerdict {
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const option = args[i]!;
    if (option === "-C") {
      if (placeOf(args[++i] ?? "..", ctx) === "outside") return "ask_gm";
    } else if (option === "-c") {
      if (!/^(?:user\.(?:name|email)=|core\.(?:quotepath|autocrlf)=|color\.\w+=|core\.pager=(?:cat)?$)/i.test(args[++i] ?? "")) return "ask_gm";
    } else if (!/^--(?:no-pager|version|no-optional-locks|literal-pathspecs)$/.test(option)) {
      return "ask_gm";
    }
  }
  const sub = args[i] ?? "version";
  const rest = args.slice(i + 1);
  const names = plain(rest);
  const first = names[0] ?? "";
  if (sub === "push") return judgePush(rest);
  if (GIT_READS.has(sub)) {
    return has(rest, /^(?:--(?:ext-diff|open-files-in-pager|output|no-index)(?:=|$)|-O)/) ? "ask_gm" : "safe";
  }
  if (sub === "tag" && has(rest, /^(?:-s|-u|--sign|--local-user)/)) return "owner";
  if (/^(?:add|rm|mv)$/.test(sub) && has(names, KEY_FILE_RE)) return "owner";
  if (sub === "commit") return has(rest, /^(?:-S|--gpg-sign)/) ? "ask_gm" : "safe";
  if (sub === "config") return has(rest, /^--get(?:-all)?$/) || first === "get" ? "safe" : "ask_gm";
  if (sub === "remote") return /^(?:|show|get-url)$/.test(first) ? "safe" : "ask_gm";
  if (sub === "stash") return /^(?:|push|save|list|show|apply|pop)$/.test(first) ? "safe" : "ask_gm";
  if (sub === "worktree") return first === "list" || (first === "add" && placeOf(names[1] ?? "..", ctx) === "inside") ? "safe" : "ask_gm";
  if (sub === "clean") return has(rest, /^(?:-n|--dry-run)$/) ? "safe" : "ask_gm";
  if (sub === "restore") return has(rest, /^(?:--staged|-S)$/) && !has(rest, /^(?:--worktree|-W)$/) ? "safe" : "ask_gm";
  if (!GIT_CHANGES.has(sub) || has(rest, GIT_RISKY_OPTION) || has(names, /:\/\/|@.+:/)) return "ask_gm";
  if (sub === "checkout" && !rest.includes("-b")) {
    // `checkout -- file` and `checkout .` throw changes away; `checkout name` changes the branch.
    return rest.includes("--") || names.length !== 1 || /[.*]$|^\.|[\\/].*\.\w+$/.test(first) ? "ask_gm" : "safe";
  }
  return "safe";
}

/** A feature branch may be pushed. The main branch, tags and rewritten history are more than that. */
function judgePush(args: readonly string[]): ApprovalVerdict {
  const [remote, ...refs] = plain(args);
  const targets = refs.map((r) => r.replace(/^\+/, "").split(":").at(-1)!.replace(/^refs\/(?:heads\/)?/, ""));
  if (
    has(args, /^--(?:tags|follow-tags|mirror|all|prune)$/) ||
    has(targets, /^(?:main|master|trunk|prod\w*|live|stable|release\S*|gh-pages|tags\/\S*|v?\d+\.\d+\S*)$/i)
  ) {
    return "owner";
  }
  const known = targets.length > 0 && targets.every((t) => t && t !== "HEAD") && !has(refs, /^[+:]/);
  return known && !has(args, /^(?:-[a-zA-Z]*[fd]|--force|--delete)/) && !/:\/\/|@.+:/.test(remote ?? "")
    ? "safe"
    : "ask_gm";
}

function judgePackageManager(
  prog: string,
  input: readonly string[],
  ctx: ApprovalContext,
  depth: number,
): ApprovalVerdict {
  const folder = input.findIndex((a) => /^(?:--prefix|-C|--dir|--cwd)$/.test(a));
  if (folder >= 0 && placeOf(input[folder + 1] ?? "..", ctx) === "outside") return "ask_gm";
  // These make the package manager run something else than the project's own script.
  if (has(input, /^--(?:script-shell|shell|node-options|userconfig|globalconfig)(?:=|$)/)) return "ask_gm";
  const args = [...input];
  while (args[0]?.startsWith("-")) {
    args.splice(0, /^(?:--prefix|-C|--dir|--cwd|-w|--workspace|--filter|-F)$/.test(args[0]) ? 2 : 1);
  }
  const names = plain(args);
  const sub = names[0] ?? "install";
  if (REGISTRY_ACCOUNT_RE.test(names.join(" "))) return has(args, /^--dry-run$/) ? "ask_gm" : "owner";
  if (/^(?:ci|install|i)$/.test(sub)) {
    const packages = names.slice(1).filter((n) => n !== input[folder + 1]);
    return packages.length === 0 && !has(args, /^(?:-g|--global|--location|--registry)/) ? "safe" : "ask_gm";
  }
  if (/^(?:ls|list|outdated|view|info|why|explain|root|bin|pack|help)$/.test(sub)) return "safe";
  if (sub === "audit") return names.length === 1 ? "safe" : "ask_gm";
  if (/^(?:exec|dlx|x)$/.test(sub)) {
    const rest = args.slice(args.indexOf(sub) + 1);
    return judgeWords(rest[0] === "--" ? rest.slice(1) : rest, ctx, depth + 1);
  }
  const named = /^(?:run|run-script)$/.test(sub);
  const script = named ? names[1] : sub === "t" ? "test" : sub;
  if (!script) return "safe";
  if (RELEASE_NAME_RE.test(script)) {
    if (/^(?:test|lint|check|verify|audit|typecheck|qa|e2e)(?![a-z])/i.test(script)) return "safe";
    return /^(?:build|bundle|dist|pack)(?![a-z])/i.test(script) ? "ask_gm" : judgeUnknown(`${prog} run ${script}`);
  }
  return (named || /^(?:test|start)$/.test(script) || prog !== "npm") && CHECK_NAME_RE.test(script)
    ? "safe"
    : "ask_gm";
}

function judgeRemoval(args: readonly string[], ctx: ApprovalContext): ApprovalVerdict {
  const targets = args.filter((a) => !a.startsWith("-") && !/^\/[a-z]$/i.test(a));
  if (targets.length === 0) return "ask_gm";
  const temp = [normalizePath(os.tmpdir()), "/tmp", "/var/tmp"];
  const verdicts = targets.map((t): ApprovalVerdict => {
    if (KEY_FILE_RE.test(t)) return "owner";
    if (placeOf(t, ctx) === "outside") {
      return temp.some((dir) => normalizePath(t).startsWith(`${dir}/`)) ? "ask_gm" : "owner";
    }
    const folder = has(args, /^-[a-zA-Z]*r|^--recursive$|^\/s$/i) || t.includes("*");
    return placeOf(t, ctx) === "inside" && !SENSITIVE_FILE_RE.test(t) && (!folder || REGENERATED_RE.test(t))
      ? "safe"
      : "ask_gm";
  });
  return worst(verdicts);
}

/** `node build.mjs`, `python -m pytest`: a file of the project whose name says that it checks something. */
function judgeScript(
  prog: string,
  args: readonly string[],
  ctx: ApprovalContext,
  depth: number,
): ApprovalVerdict {
  const text = [prog, ...args].join(" ");
  const files = filesIn(args);
  const module = args.indexOf("-m");
  if (module >= 0 && prog.startsWith("py")) {
    const name = args[module + 1] ?? "";
    if (/^(?:unittest|compileall|py_compile)$/.test(name)) return judgeFiles(files, ctx, "read");
    return CHECK_TOOLS.has(name) ? judgeWords([name, ...args.slice(module + 2)], ctx, depth + 1) : judgeUnknown(text);
  }
  const checks = prog === "node" && has(args, /^--(?:test|check)$/);
  if (has(args, /^(?:-e|--eval|-p|--print|-c|-r|--require|--import|--loader|--experimental-loader|--env-file\S*|-)$/)) {
    return "ask_gm";
  }
  if (args.length === 1 && /^(?:-v|-V|--version)$/.test(args[0]!)) return "safe";
  const names = plain(args);
  const script = names.find((n) => /\.(?:[cm]?[jt]sx?|py)$/.test(n)) ?? names[0] ?? "";
  const base = script.split(/[\\/]/).at(-1)!;
  const packaged = base.replace(/\.[cm]?js$/, "");
  if (/(?:^|[\\/])node_modules[\\/]/.test(script) && CHECK_TOOLS.has(packaged) && placeOf(script, ctx) === "inside") {
    return judgeWords([packaged, ...args.slice(args.indexOf(script) + 1)], ctx, depth + 1);
  }
  const isTest = /^test_\w+\.py$|[._-](?:tests?|spec|e2e)\.\w+$/i.test(base);
  if (!checks && !isTest && (!CHECK_NAME_RE.test(script) || RELEASE_NAME_RE.test(base))) return judgeUnknown(text);
  return judgeFiles([script, ...files].filter(Boolean), ctx, "read");
}

/** Arguments that are written like a path. */
function filesIn(args: readonly string[]): string[] {
  return args
    .map((a) => (a.startsWith("-") ? (/=(.+)/.exec(a)?.[1] ?? "") : a))
    .filter((a) => /^(?:~|\/|[a-z]:|\.)/i.test(a) || /^\S*[\\/]\S*$/.test(a))
    .filter(Boolean);
}

const SAFE_ENV_RE =
  /^(?:CI|NODE_ENV|FORCE_COLOR|NO_COLOR|TZ|LANG|LC_ALL|DEBUG|PYTHONUTF8|PYTHONIOENCODING|PYTHONDONTWRITEBYTECODE|RUST_BACKTRACE|RUST_LOG|VITEST\w*|CARGO_TERM_COLOR|MSYS_NO_PATHCONV)=/;
const SAFE_SED_RE =
  /^(?:\d+|\$|\/[^/]*\/)?(?:,(?:\d+|\$|\/[^/]*\/))?[pdq]$|^s([/|#,])(?:(?!\1).)*\1(?:(?!\1).)*\1[gIip0-9]*$/;
/** Where the programs of the system and of the project's packages lie. */
const INSTALLED_RE =
  /^(?:\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/[^/]+|(?:[a-z]:|\/[a-z])\/(?:program files(?: \(x86\))?|windows\/system32)\/.+|(?:\.\/)?(?:[\w@.-]+\/)*node_modules\/\.bin\/[^/]+|(?:\.\/)?\.?venv\/(?:bin|scripts)\/[^/]+)$/i;

function judgeWords(input: readonly string[], ctx: ApprovalContext, depth: number): ApprovalVerdict {
  let words = [...input];
  while (words[0] && /^[A-Za-z_]\w*=/.test(words[0])) {
    if (!SAFE_ENV_RE.test(words[0])) return worst(["ask_gm", judgeUnknown(words.slice(1).join(" "))]);
    words.shift();
  }
  if (words[0] === "time" || words[0] === "cross-env") return judgeWords(words.slice(1), ctx, depth);
  if (words[0] === "timeout" && /^\d+[smh]?$/.test(words[1] ?? "")) words = words.slice(2);
  const called = (words[0] ?? "").replace(/^\\(?=\w)/, "").replace(/\\/g, "/");
  if (!called) return "safe";
  const args = words.slice(1);
  const text = words.join(" ");
  const prog = called.split("/").at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  if (called.includes("/") && !INSTALLED_RE.test(called) && !/^\.\/(?:gradlew|mvnw)(?:\.bat|\.cmd)?$/i.test(called)) {
    // The signing programs lie in the folder of the Android SDK, so they are called by their path.
    if (/^(?:apksigner|jarsigner|keytool|signtool|codesign)$/.test(prog)) return judgeOutsideTool(prog, args);
    return judgeUnknown(text);
  }

  const inner =
    /^(?:bash|sh|zsh|dash)$/.test(prog) && /^-[a-z]*c$/.test(args[0] ?? "") && args.length === 2
      ? args[1]!
      : prog === "cmd" && /^\/c$/i.test(args[0] ?? "")
        ? // To cmd a ' is a letter like every other: what stands between two of them is run.
          args.slice(1).join(" ").replace(/'/g, "")
        : /^(?:powershell|pwsh)$/.test(prog)
          ? /^(?:-(?:nologo|noprofile|noninteractive|executionpolicy \w+) )*-c(?:ommand)? ([\s\S]+)$/i.exec(args.join(" "))?.[1]
          : undefined;
  if (inner !== undefined) return depth < 3 ? judgeLine(inner, ctx, depth + 1) : "ask_gm";
  if (/^(?:sudo|doas|env|nohup|nice|xargs|start|start-process|exec|command|watch)$/.test(prog)) {
    return worst(["ask_gm", judgeWords(args.slice(args.findIndex((a) => !a.startsWith("-"))), ctx, depth + 1)]);
  }
  if (prog === "eval") return depth < 3 ? worst(["ask_gm", judgeLine(args.join(" "), ctx, depth + 1)]) : "ask_gm";

  if (REMOVES_FILES.has(prog)) return judgeRemoval(args, ctx);
  if (OUTSIDE_TOOLS.has(prog) || prog.startsWith("mkfs.")) return judgeOutsideTool(prog, args);
  if (/^(?:docker|podman)$/.test(prog)) return /^(?:push|login|logout)\b/.test(plain(args).join(" ")) ? "owner" : judgeUnknown(text);
  if (/^(?:cargo|poetry|uv|pdm|gem|nuget|dotnet|dart|flutter|pod|lerna|changeset)$/.test(prog)) {
    if (/^(?:(?:nuget|pub|trunk) )?(?:publish|push|yank|owner|login|logout|deploy|release)\b/.test(plain(args).join(" "))) {
      // `dotnet publish` only writes files into the build folder.
      return prog === "dotnet" && args[0] === "publish" ? "ask_gm" : "owner";
    }
  }
  if (/^mvnw?$/.test(prog) && has(plain(args), /^(?:deploy|release:|.*:deploy)/)) return "owner";

  if (prog === "git") return judgeGit(args, ctx);
  if (/^(?:npm|pnpm|yarn|bun)$/.test(prog)) return judgePackageManager(prog, args, ctx, depth);
  if (/^(?:npx|bunx|pnpx)$/.test(prog)) {
    const at = args.findIndex((a) => !a.startsWith("-"));
    return at >= 0 && args.slice(0, at).every((o) => /^(?:-y|--yes|--no|--no-install|--)$/.test(o))
      ? judgeWords(args.slice(at), ctx, depth + 1)
      : worst(["ask_gm", judgeUnknown(text)]);
  }
  if (/^(?:popd|exit)$/.test(prog) || (prog === "set" && args.length > 0 && args.every((a) => /^(?:-[euxo]+|pipefail)$/.test(a)))) return "safe";
  if (READ_ONLY.has(prog)) {
    if (/^(?:rg|tree|sort)$/.test(prog) && has(args, /^(?:--pre|--hostname-bin|-o|--output)(?:=|$)/)) return "ask_gm";
    if (ONLY_TEXT.has(prog)) return "safe";
    const named = plain(args).filter((a) => !/^\/[a-z]{1,2}$/i.test(a));
    return judgeFiles(PATTERN_FIRST.has(prog) ? named.slice(1) : named, ctx, "read");
  }
  if (prog === "find" || prog === "fd") {
    return has(args, /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$|^(?:-x|-X|--exec|--exec-batch)$/)
      ? "ask_gm"
      : judgeFiles(filesIn(args), ctx, "read");
  }
  if (prog === "sed" || prog === "awk") {
    const [script = "", ...files] = plain(args);
    const harmless = prog === "sed" ? SAFE_SED_RE.test(script) : !/system|getline|[|>]/.test(script);
    return harmless && !has(args, /^(?:-f|--file|-e|--expression)/)
      ? judgeFiles(files, ctx, has(args, /^-i|^--in-place/) ? "write" : "read")
      : "ask_gm";
  }
  if (WRITES_FILES.has(prog)) return judgeFiles(plain(args).filter((a) => !/^\/[a-z]$/i.test(a)), ctx, "write");
  if (/^(?:curl|wget|iwr|invoke-webrequest|invoke-restmethod)$/.test(prog)) {
    const urls = plain(args).filter((a) => /^\w+:\/\/|^localhost|^127\./.test(a));
    const local = urls.length > 0 && urls.every((u) => /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(u));
    return local && !has(args, /^(?:-o|-O|--output\S*|-K|--config|-T|--upload-file|-OutFile)$/)
      ? "safe"
      : worst(["ask_gm", judgeUnknown(text)]);
  }
  if (/^gradlew?$/.test(prog)) {
    const tasks = plain(args).filter((t) => !GRADLE_TASK_RE.test(t));
    // A release bundle that stays on this computer is preparation; uploading it is not.
    if (tasks.length === 0) return "safe";
    return tasks.every((t) => /^:?(?:[\w-]+:)*(?:assemble|bundle)\w*$/.test(t)) ? "ask_gm" : judgeUnknown(text);
  }
  if (/^(?:g?make|just|rake|task)$/.test(prog)) {
    const targets = plain(args).filter((a) => !a.includes("="));
    return targets.every((t) => CHECK_NAME_RE.test(t) && !RELEASE_NAME_RE.test(t)) ? "safe" : judgeUnknown(text);
  }
  if (/^(?:node|tsx|ts-node|python|python3|py)$/.test(prog)) return judgeScript(prog, args, ctx, depth);
  const tool = CHECK_TOOLS.get(prog === "mvnw" ? "mvn" : prog);
  if (tool?.test(plain(args).join(" ")) && !has(args, /^-(?:exec|toolexec|allowProvisioningUpdates|exportArchive)/)) {
    return judgeFiles(filesIn(args), ctx, "read");
  }
  return judgeUnknown(text);
}

/** A line that cannot be read for sure is never safe; what it plainly names can still be the owner's. */
function judgeUnreadable(line: string): ApprovalVerdict {
  const verdicts: ApprovalVerdict[] = ["ask_gm"];
  if (judgeUnknown(line) === "owner") verdicts.push("owner");
  for (const m of line.matchAll(/(?:^|[;&|({`\n])\s*([\w./\\:-]+)((?:[ \t]+[^\s;&|()`]+)*)/g)) {
    const prog = m[1]!.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
    if (OUTSIDE_TOOLS.has(prog)) verdicts.push(judgeOutsideTool(prog, m[2]!.trim().split(/\s+/).filter(Boolean)));
  }
  return worst(verdicts);
}

function judgeLine(line: string, ctx: ApprovalContext, depth: number): ApprovalVerdict {
  const text = dropTextBlocks(line);
  const parts = splitCommand(text);
  if (!parts || parts.length === 0) return judgeUnreadable(text);
  let here = ctx;
  return worst(
    parts.map(({ words, writes }) => {
      const files = writes.filter((w) => !/^(?:\/dev\/(?:null|stdout|stderr)|nul)$/i.test(w));
      if (/^(?:cd|pushd|set-location)$/i.test(words[0] ?? "")) {
        const folder = words[1] ?? "~";
        if (placeOf(folder, here) === "outside") {
          here = { ...here, cwd: "/elsewhere" };
          return "ask_gm";
        }
        here = { ...here, cwd: isAbsolute(normalizePath(folder)) ? folder : `${here.cwd ?? here.roots[0] ?? "."}/${folder}` };
        return "safe";
      }
      return worst([judgeWords(words, here, depth), judgeFiles(files, here, "write")]);
    }),
  );
}

/** Work folders that are really one project, never a whole drive or the owner's home folder. */
export function usableRoots(paths: readonly (string | null | undefined)[]): string[] {
  const home = normalizePath(os.homedir());
  return paths.filter((p): p is string => {
    if (!p?.trim()) return false;
    const own = normalizePath(p);
    return own.split("/").filter(Boolean).length > 1 && own !== home && !home.startsWith(`${own}/`);
  });
}

/** Nobody can judge more than this at a glance, and reading it here would only cost time. */
const MAX_COMMAND_CHARS = 16_000;

export function judgeCommand(command: string, ctx: ApprovalContext): ApprovalVerdict {
  if (!command.trim() || command.length > MAX_COMMAND_CHARS) return "ask_gm";
  const elsewhere =
    Boolean(ctx.cwd) && ctx.roots.length > 0 && placeOf(ctx.cwd!, { roots: ctx.roots }) === "outside";
  const here = { roots: ctx.roots, cwd: ctx.cwd || ctx.roots[0] || null };
  let verdict = judgeLine(command, here, 0);
  // PowerShell takes ‘ and “ for quotes too, so a command can be hidden between them.
  const straight = command.replace(/[‘’‚‛]/g, "'").replace(/[“”„]/g, '"');
  if (straight !== command) verdict = worst([verdict, judgeLine(straight, here, 0)]);
  // The team signs apps itself. Whatever else is in the line keeps it with him.
  const look: Parameters<typeof onlySignsHere>[1] = {
    isSafe: (words) => judgeWords(words, here, 0) === "safe",
    isInside: (path) => placeOf(path, here) !== "outside",
  };
  if (verdict === "owner" && onlySignsHere(command, look)) verdict = "ask_gm";
  return elsewhere ? worst([verdict, "ask_gm"]) : verdict;
}

const PAYS_RE = /(?:^|[^a-z])(?:pay(?:ment)?s?|purchase|buy|billing|invoices?|subscriptions?|charges?|stripe|paypal)(?![a-z])/i;
const KEYS_RE =
  /(?:^|[^a-z])(?:keytool|codesign|jarsigner|apksigner|signtool|notarytool|altool|stapler|gpg|iam|login|logout|tokens?|secrets?|credentials?|certs?|certificates?|passwd|sign(?:ing)?)(?![a-z])/i;

/** Of what only the owner may allow: which of his matters it is. "approval" when its words name none of them. */
export function matterOfRequest(text: string): ConfirmedMatter {
  const said = findOwnerGate(text, "report");
  if (said !== "none") return said;
  if (PAYS_RE.test(text)) return "financial_spend";
  if (KEYS_RE.test(text)) return "physical_hardware_or_keys";
  return RELEASE_NAME_RE.test(text) || PRODUCTION_RE.test(text) ? "live_public_release" : "approval";
}

/**
 * Antigravity asks for permission before every tool of this plugin too, and names nothing but the tool. Each of them
 * checks by itself what its caller may do. A command for the shell comes with the folder it runs in.
 */
const isOwnTool = ({ command, cwd }: Record<string, unknown>): boolean => cwd === null && typeof command === "string" && /^MCP Tool hq_[a-z_]+$/.test(command);

const READING_TOOLS = /^(?:read|grep|glob|ls|list|search|todowrite|websearch|webfetch|notebookread)$/i;

/** Judges the `subject` of a provider's approval request (see the SDK's pending interactions). */
export function judgeApprovalSubject(
  subject: unknown,
  reason: string,
  ctx: ApprovalContext,
): ApprovalVerdict {
  if (!subject || typeof subject !== "object") return "ask_gm";
  const s = subject as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  let verdict: ApprovalVerdict = "ask_gm";
  if (s.kind === "command") {
    verdict = ctx.providerId === "acp-antigravity" && isOwnTool(s) ? "safe" : judgeCommand(str(s.command), { ...ctx, cwd: str(s.cwd) || null });
  } else if (s.kind === "file_change") {
    const paths = [s.writeScope, s.path, ...(Array.isArray(s.paths) ? s.paths : [])].map(str).filter(Boolean);
    if (paths.length > 0) verdict = judgeFiles(paths, ctx, "read");
  } else if (s.kind === "tool_use") {
    const shown = (s.presentation ?? {}) as { title?: unknown; detail?: unknown };
    verdict = READING_TOOLS.test(str(s.tool))
      ? "safe"
      : judgeUnknown([str(s.tool), str(shown.title), str(shown.detail)].join("\n").replace(/_+/g, " "));
  } else if (s.kind === "plan") {
    verdict = findOwnerGate(str(s.plan), "report") === "none" ? "ask_gm" : "owner";
  } else if (s.kind === "permission_grant") {
    const files = (s.permissions as { fileSystem?: { read?: unknown; write?: unknown } | null } | undefined)?.fileSystem;
    const paths = [files?.read, files?.write].flatMap((v) => (Array.isArray(v) ? v.map(str) : []));
    verdict = has(paths, KEY_FILE_RE) ? "owner" : "ask_gm";
  }
  // The agent's own reason counts only against it.
  return verdict === "ask_gm" && findOwnerGate(reason) !== "none" ? "owner" : verdict;
}
