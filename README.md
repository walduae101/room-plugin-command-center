# Command Center (`room-plugin-command-center`) `v1.0.9`

An autonomous Executive GM orchestration board for **Cloudroom** (`>=221.0`, Plugin SDK `>=0.6.65`). Coordinate every project through isolated GM and specialist chats, track honest evidence-backed progress, run Swarm pipelines with DAG dependency locks, and use full host capabilities with bidirectional Live Takeover.

## Highlights

- **Unified Model Controller, Editable Priority & Dual Cloudroom Credits Toggles:** Reads activated/hidden agents and picker order directly from Cloudroom Harness settings (`room.sdk.system.config()`), shows only active agents in exact order, syncs Cloudroom's global `+ New Thread` default provider to the top healthy fallback automatically (returning on recovery), provides a drag-and-drop / accessible reorderable priority list, separates Cloudroom Credits toggles for **Cloud agents** (`false` by default) and **Uncensored agents** (`true` by default), injects live model availability into GMs with `hq_model_controller` mid-work switching, and recovers active workers immediately on provider outage. Includes Antigravity `1P`/`3P` separate quota buckets, multi-account rotation (`accounts.list` / `accounts.use`), active `5`-minute early-reset recovery probes, GM-hired `auto` mode with healthy-first spawn gating, async non-task `failed` auto-rotation, and AI Critic failover.
- **Safe Declarative Generative UI & Decision Focus Deck:** Task-adaptive interactive cards (`7` archetypes, `12` composable zero-XSS blocks, `Trusted Chrome` protection for critical gates) across all `5` human-interaction surfaces, keyboard triage (`1`/`2`/`3`/`Enter`/`Esc`, `Shift+Ctrl/Cmd+K`, `6.5s` Undo), and live Quota Radar KPI strip.

- **Executive GM + Per-Project GM + Persistent Agent Chats:** One Golden Executive GM boardroom (with real-time live follow-ups and `1-Click Project Quick-Ignite` for dormant repos) oversees the portfolio while every project has its own isolated GM chat and every specialist seat has its own persistent chat.
- **Command Palette (`Ctrl+K`), Pre-Flight Doctor & Velocity Sparkline:** Instant fuzzy navigation (`Ctrl+K` / `Cmd+K`), read-only `Pre-Flight` DAG wave & `ownedPaths` conflict forecaster with `1-Click Self-Heal`, pure-SVG `7`-day Velocity Sparkline + Morning Storyboard, and interactive `Before/After` Visual Diff Slider inside the evidence Lightbox.
- **Project Memory (Brownfield Continuity):** Automatically absorbs achieved work, user preferences, pinned owner rules, architecture notes, and recent Git history into `Project Memory` (with secret redaction and symlink-safe reads).
- **AI Agent Orchestration (`v2.0` -> `v4.0`):**
  - **DAG + `ownedPaths` Locks & Merge Train:** Dependency-aware task dispatch, isolated `managed-worktree` execution (with project `hostId`), safe conflict resolution, and pre-rollback dirty-tree protection.
  - **Deterministic Verification Harness & 2-Stage Critic:** Strict allowlist verification runner with redacted execution receipts (`ExecutionReceipt`) and handoff packets (`HandoffPacket`).
  - **Loop Guard, Context Hygiene & Playbook:** Detects silent stalls/doom loops, auto-compacts bloated contexts, and injects learned project lessons.
  - **Adaptive Router & Local Model Fallback:** Health/quota-aware routing with optional local model fallback (`Ollama` / `LM Studio` discovery).
- **Full Capabilities & Live Takeover (`Capabilities & MCP Hub`):** Discover host permissions, built-in browser, `browser-harness`, `Computer Use`, `MCP` connectors (`OAuth`/custom HTTPS), and persistent `PTY` terminals. Approve pending interactions live (fail-closed with truncation warnings) and hand control back and forth without killing agent tabs or threads.
- **FinOps Budget, Scheduled QA & Phone Push Alerts:** Daily delta token ledger per project (`task_cost_daily`), soft alerts (`80%`), optional hard auto-pause (`100%`), scheduled QA verification loops, and `Phone Push` relay (urgent events ON by default; milestones OFF).
- **GitHub Import, Merge Projects & Universal References:** Scan/import GitHub repositories into per-repo folders, merge projects cleanly, and attach docs, PDFs, JSON, links, notes, or local files.
- **3 Autonomy Modes & 5 Exclusive Owner Gates:** `Supervised`, `Autopilot + Gates`, and `Full Autonomous` — always hard-protecting spend, live public releases, physical hardware/keys/`2FA`, legal decisions, and final launch sign-off.
- **Bilingual (`EN / AR`) with Western Numerals (`0-9`):** Full English (`LTR`) and Arabic (`RTL`) UI, `Light` / `Dark` WCAG AA contrast, `30` awareness sounds, and interactive chat link preview/recovery.

## Installation

### Direct Install in Cloudroom Desktop (Recommended)

1. Open **Plugins** in Cloudroom Desktop.
2. Click the download icon (**Install plugin from a link**).
3. Paste:
   ```text
   https://github.com/walduae101/room-plugin-command-center
   ```
4. Click **Install**. Cloudroom compiles the plugin locally from source.

### Install via CLI

```sh
room-cli plugin install https://github.com/walduae101/room-plugin-command-center --yes
```

Track `v1.x` releases:

```sh
room-cli plugin install git:https://github.com/walduae101/room-plugin-command-center.git@semver:^1.0.0 --yes
```

### Local Development Install

```sh
npm install
npm run build
room-cli plugin install path:/absolute/path/to/room-plugin-command-center --yes
```

## Switching Language (English / Arabic)

Fresh installs start in **English (`LTR`)** and switch instantly between English and Arabic (`RTL` with Western `0-9` numerals) with no restart required:

1. **More menu (`⋯`):** Click **`Switch to English`** / **`التبديل للعربية`**.
2. **Settings tab:** Choose **`English (LTR)`** or **`العربية (RTL)`** under **Interface language**.

## CLI Reference

```sh
room-cli command-center status
room-cli command-center portfolio
room-cli command-center tasks [projectId]
room-cli command-center agents
room-cli command-center decisions
room-cli command-center gm
room-cli command-center audit-human [projectId]
room-cli command-center defaults
room-cli command-center apply-defaults --file ./defaults.json
room-cli command-center sweep [--unblock <projectId>]
```

## Security & Data Storage

- All board state lives locally in SQLite (`<dataDir>/plugins/command-center/data.db`), and browser captures are stored outside user Git repositories (`<dataDir>/plugins/command-center/browser-evidence/`).
- No telemetry or third-party cloud endpoints are embedded in this plugin.
- HTTP media/report/icon routes enforce `{ auth: "local" }`, `realpath` root containment, sensitive-file blocking (`.env`, `.ssh`, `.aws`, `.npmrc`, `*.pem`, `*.key`, `*.sqlite*`, etc.), UNC blocking, `SVG` namespace sanitization, and `Content-Security-Policy: sandbox; default-src 'none'`.
- Agent tool handlers enforce caller role and project scope (`fail-closed`) and block public `*.cloudroom.page` publishing without explicit owner confirmation.

## Development & Verification

```sh
npm run typecheck
npm test
npm run build
```

---

## البدء السريع (العربية)

لوحة قيادة تنفيذية متكاملة لـ **Cloudroom** تنسّق جميع مشاريعك عبر مدير عام تنفيذي واحد (`Executive GM`) مع محادثة مستقلة لكل مدير مشروع ولكل وكيل، وتضم **Smart AI Harness** مع تعدد الحسابات وموازنة الحصص تلقائيًا (`conserve` / `balanced` / `redeem_surplus`)، وواجهة **Generative UI** التفاعلية الآمنة مع **Decision Focus Deck** (`Shift+Ctrl/Cmd+K` وتراجع `6.5s`)، ومحرك تنسيق `v4.0` يشمل `DAG` و`Merge Train` و`Verification Harness` و`Live Takeover` و`Capabilities & MCP Hub` و`FinOps` وإشعارات الجوال (`Phone Push`).

- **التثبيت المباشر من Cloudroom Desktop:** افتح **Plugins** ثم أيقونة التحميل (**Install plugin from a link**)، والصق الرابط `https://github.com/walduae101/room-plugin-command-center` واضغط **Install**.
- **التثبيت عبر CLI:** `room-cli plugin install https://github.com/walduae101/room-plugin-command-center --yes` (أو متابعة إصدارات `v1.x`: `room-cli plugin install git:https://github.com/walduae101/room-plugin-command-center.git@semver:^1.0.0 --yes`).
- **تبديل اللغة الفوري (`EN / AR`):** عبر قائمة **`⋯`** (**`التبديل للعربية`** / **`Switch to English`**) أو من تبويب **الإعدادات -> لغة الواجهة**، بدعم كامل لـ `RTL` وأرقام غربية `0-9` فقط وتباين `WCAG AA` في الوضعين الفاتح والداكن.
- **الحوكمة والأمان:** `3` أوضاع استقلالية مع حماية صلبة لبوابات المالك الـ `5`، وعزل لقطات المتصفح خارج مستودع `Git`، وحجب شامل للأسرار والمسارات الحساسة وروابط `UNC`.

## License

MIT
