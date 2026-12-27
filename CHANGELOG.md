# Changelog

## 1.0.4 — 2026-12-27

- **Smart AI Harness, Token Saver & Multi-Account Rotation (`accounts.list` / `accounts.use`):**
  - Enabled by default (`autoModelHarnessEnabled: true`): inspects per-provider quota balances and reset windows to pace work dynamically (`conserve`, `balanced`, `redeem_surplus`), auto-upgrades effort on technical struggle (while delegating non-technical blockers to Project GM), and redeems expiring surplus quota before reset.
  - Added seamless Multi-Account rotation across accounts of the same provider via Cloudroom `accounts.list` / `accounts.use` with privacy-masked labels and opaque `acc_*` identifiers.
  - Added 5-level override hierarchy (`Executive GM` -> `All Projects' GM` -> `Per-Project GM` -> `All Agents` -> `Per-Project Agents`) plus automatic Safety Refusal failover (alternate standard provider -> Cloudroom `uncensored` fallback).
- **Hybrid Safe Declarative Generative UI (`InteractionUiSpec`) & Next-Level UX:**
  - Added zero-XSS declarative Generative UI engine (`7` task-matched archetypes and `12` composable blocks with `Trusted Chrome` separation for critical/approval gates and automatic secret-field stripping -> `Live Takeover` handoff) across all `5` human-interaction surfaces (`NeedsYouCard`, `ClarificationCards`, `LiveTakeoverTray`, `DeskMonitor`, `ReviewDrawer`).
  - Added **Decision Focus Deck** (instant keyboard triage `1`/`2`/`3`/`Enter`/`Arrow`/`Esc`, global shortcut `Shift+Ctrl/Cmd+K`, and `6.5s` Undo toast), **Smart Harness Quota Radar** (header pill + real-telemetry 4-KPI strip), inline evidence preview, and quick-reply chips.
- **Final Ship Audit Hardening (`P0`–`P2`):**
  - Fixed `TaskDagView` React Rules of Hooks crash on empty boards, enforced fail-closed `assertCallerProjectScope` across all `24` tools + `boardRole: "project_gm"` isolation, fail-closed `evidence-extractor`, expired cooldown `pacing_regime` reset, `applyProjectGmToAll` / `gmModelPool` sync, and `emptyRpcInputSchema` eliminating `getBoardSnapshot`/`setTaskDependencies` RPC validation errors.
  - Added `wrapUntrustedData` (`OWASP LLM01`) prompt-injection framing, SVG `<?xml-stylesheet?>` / `DOCTYPE` raw-source validation, hardened autonomous denylist & `--prefix` verification allowlist, symlink/size caps in merge/import/refs, fresh `:memory:` SQLite `escalations` column migration ordering, and WCAG AA (`>= 4.5:1`) Light/Dark + RTL polish.

- **Deep Pre-Ship Audit Remediation (Security, Concurrency, Runtime & UI/RTL):**
  - Locked down `designOptions[].previewPath` to image-only paths within project roots and split image vs text exact-path allowlists in SQLite (`getRegisteredMediaAndEvidencePathsSplit`).
  - Tightened `isSafeExternalWorkerArtifactPath()` against `..` traversal, browser/system `AppData/Local` profiles, and non-visual files while keeping live QA screenshots working; blocked Windows bare `/` ADS/reserved-device bypasses in `isSafeAbsoluteLocalPath()`.
  - Enforced centralized `assertCallerProjectScope()` across all 11 previously unguarded agent tools, scoped visible Project GM callers to their own project, and introduced least-privilege `executive_ops` toolset with `<untrusted_worker_output>` framing and secret redaction.
  - Closed SVG TOCTOU (`readRes.buf` direct response + `O_NOFOLLOW` streaming), orphan `.tmp` cache exhaustion (concurrency cap `3` + `5m` cleanup + `Map<string, Promise>` single-flight mirrors), `revealOnly` chat-link leaks, SSRF in `isSafeMcpCustomUrl` (IPv6 bracket strip, RFC1918/metadata/credentials block), `verification-harness` subcommand allowlists, secret exclusion during `project-merge`, and `allow_once` auto-resolution in `interaction-bridge`.
  - Fixed live `plugin.log` bugs: fast-fail `HTTP 409` workspace/non-git errors (`nonGitProjectCache` + `.git` probe eliminating 6x wasted model-pool retries), `getBoardSnapshot` RPC optional input, L1 Project GM provider failover, `c.req.header` mock/runtime fallback, and literal `NEVER emit /api/v1/plugins/thread-pages/http/page links.` guard.
  - Added single-flight `withSingleFlightEnsure` mutex across GM/agent thread creation, `BoundedMap` LRU+TTL caps across server maps, SQLite `WAL` + `busy_timeout=5000` + 4 indexes + periodic activity pruning + 3-query `GROUP BY` cost summaries, cached `buildAllowedEvidencePolicy` (`getProjectSourcePaths()` + `rootsPreResolved: true`), async `fs.promises` uploads, non-blocking Scheduled QA in `watchdog.ts`, preserved `mergeReopenHandler` on reload, and server-side peer `hopDepth` computation.
  - Fixed Settings vs Plan `.cc-switch-track/.cc-switch-thumb` RTL CSS collision, `[dir="rtl"] .cc-budget-fill` transform origin, `ModalPortal` clipping out of `.cc-shell`, `CapabilitiesHub`/`app.tsx`/`store.ts` snapback & draft-wipe races, `rAF`-throttled `hideNativeFollowUps` observer, stable Executive GM dismiss IDs, `ApprovalEvidenceView` `useMemo` + `HEAD` race guard, and unhandled promise rejections.
- **5 High-Impact Pre-Ship Upgrades:**
  - **Command Palette (`Ctrl+K` / `Cmd+K`):** Instant fuzzy jump across projects, GM chats, pending owner actions, active tasks, and quick actions.
  - **Pre-Flight Flight Check, Wave Forecaster & 1-Click Self-Heal:** Audits providers, Git vs non-Git repos, DAG waves, same-wave `ownedPaths` conflicts, token range, and SQLite/cache health with safe one-click recovery (embedded in Overnight modal and Settings).
  - **Interactive Before/After Visual Diff Slider:** Side-by-side `clip-path` comparison inside the evidence Lightbox with smart pair detection and RTL-aware pointer/slider/keyboard controls.
  - **1-Click Project Quick-Ignite:** Scans dormant repo metadata (`README`, manifest, `git log` redacted) and pitches a 3-milestone starter roadmap straight into the Golden Executive GM boardroom.
  - **Portfolio Velocity Sparkline & Morning Storyboard:** Pure-SVG 7-day completion sparkline, KPI pills, and top 3 visual wins thumbnails in `Focus` and Executive GM.
- **Executive GM Boardroom & Preview Fixes:**
  - Isolated Golden Executive GM from worker tabs with real-time `ExecutiveLiveFollowUps` (4 smart lenses + custom follow-ups) and hidden `Executive Ops` background runner.
  - Added bounded `250 MB` LRU `evidence-cache/` with `ENOENT` fallback, `ETag`/`304`, and Portal Lightboxes with filmstrip navigation.
- **Final Pre-Release Security & Reliability Hardening:**
  - Closed `allowedRoots` bypass in `findRecoveredChatLinkMatch` (only actual thread Markdown link matches qualify for `fromThread: true`), prevented passive right-click `inspectOnly` and directory links from poisoning `approvedChatLinkPaths`, and isolated explicitly clicked directories into a short-lived reveal-only map.
  - Hardened local path handling against mixed-slash UNC prefixes (`/\`, `\/`), Windows ADS (`::$DATA`), DOS device names (`CON`/`NUL`/`COM1..9`/`LPT1..9`), and non-local `file://host/...` URLs; enforced policy checks prior to `realpath`/`stat` in `/preview-image`, `openOrRevealLocalAsset`, and `addProjectReferenceLocalPath`.
  - Eliminated symlink-swap re-resolution on `allowedExactFiles`, added single-FD `O_NOFOLLOW` bounded reads, expanded `isSensitiveLocalFile` (`.git/config`, `.git-credentials`, `secrets.yml`, `application_default_credentials.json`, agent config directories, `*.p8`, `*.jwk`, `*.kdbx`, etc.), enforced `isSafeProjectSvg` and `Content-Security-Policy: sandbox; default-src 'none'` on `/preview-image` and `/evidence-media` SVGs, and added `db.getProject` checks on `/project-icon`.
  - Hardened `InteractiveThreadChat` against `javascript:` / `vbscript:` / `data:` / `blob:` across `Ctrl`/`Shift`/`Cmd` clicks, aux clicks, and right-clicks; blocked `window.open` fallback on explicit server rejection; moved `.cc-link-context-menu` and preview modal into `document.body` portals with `Escape` and backdrop dismissal.
- **Live Latency & Compaction Fixes:**
  - Local-first project icon lookup (`< 5ms`) with `3,500ms` SDK timeout fallback instead of `30s` stalls on unreachable hosts.
  - Parallelized `buildTaskApprovalPackage` host SDK calls with `3,500ms` soft timeouts and lightweight `db.listSubtasksForTask`.
  - Handled `HTTP 409` ("already compacting") in `context-hygiene.ts` as a quiet cooldown instead of warning spam.
  - Persisted pagination `queryMode` in `collectThreadMarkdownMessages` and bounded server-side thread tracking maps to `500` entries.
- **Database, UI/UX Polish & Accessibility:**
  - Fixed `task_cost_daily` cleanup in `deleteProjectCascade` and upsert merging in `mergeProjects`; cleared `pinned`/`pin_order` when hiding projects; stopped `updateProjectPinOrder` from overwriting `updated_at` on unpin.
  - Upgraded auto first-word `RTL`/`LTR` observer to incremental per-element `rAF` updates (skipping `keyup` and full-history rescans during streaming), added ProseMirror list selectors, fixed `detectFirstWordDir` for BOM, Arabic-Indic digits, and `**A3.2 · مهمة**`.
  - Fixed `Alt+ArrowUp`/`Alt+ArrowDown` pinned reordering during active search, added single-flight coalescing for rapid pin reorders, filtered hidden projects out of `DeskMonitor` and `GmChatFixedTab`, added full `combobox`/`listbox` ARIA + scroll-into-view + clear-on-close to Project Picker, and fixed `ApprovalEvidenceView` LRU caching and `CapabilitiesHub` request cancellation & push rollback.
  - Polished CSS contrast (`#2563eb` update CTA, `var(--cc-primary-fg)` site link, idle pin visibility `0.62`), collapsed-rail touch target width (`64px`), scoped `a::after` link icon away from images/SVGs/anchors/mentions, and moved `.cc-budget-fill` to GPU-composited `transform` under `prefers-reduced-motion`.

## 1.0.3 — 2026-12-26

- **Orchestration v2.0–v4.0 & Live Takeover:** Added DAG dependency scheduling, `ownedPaths` locks, `Merge Train`, deterministic verification harness receipts, 2-stage critic, loop guard, context hygiene, adaptive router, `Capabilities & MCP Hub`, bidirectional `Live Takeover`, `FinOps` daily budgets, scheduled QA, and `Phone Push` alerts.
- **Project Memory, GitHub Import, Project Merge & Cloudroom-Style Links:** Added brownfield `Project Memory`, GitHub repo scanning/import, project merging, per-project GM and specialist chats, Golden Executive GM styling, pinned + activity-sorted project lists, and interactive chat link preview/context menu.
- Removed redundant header `عربي / EN` toggle (kept in `⋯` menu and **Settings -> Interface language**).

## 1.0.2 — 2026-12-26

- **Autonomous Review Resolution Loop (`watchdog.ts` + `orchestrator.ts` + `governance-policy.ts`):**
  - Continuously resolves stale `gm_review` / `executive_review` items when Executive GM is idle:
    - Auto-approves verified internal non-critical work in `full_autonomous` projects (`approve_technical` / `task_gm_approved`).
    - Auto-defers prerequisite/dependency waits silently to `gm_dependency_hold` (e.g. store submissions waiting on signed builds or `LIVE` tests waiting on deploys).
    - Auto-escalates genuine physical hardware/Mac/device/signing-only blockers (zero open local bugs) to L3 `human` with 3 plain-language choices and a recommendation.
    - Nudges idle Executive GM (consolidated batch with `10m` cooldown) and triggers self-healing revisions for fixable software bugs / `HOLD` gaps.
  - Prioritizes the latest `criticSummary` and latest 2 evidence rounds so historical superseded `HOLD` notes never block final approvals or mask hardware escalations.
- **Unified 3-Surface Owner Visibility:**
  - Notification Bell (`AwarenessBellPopover`) now pins live `pendingItems` (active L3 escalations, owner review gates, blocking open questions, manual blocked tasks) even across reloads, synced 100% with `Focus` (`الآن`) and the new Project Page Owner-Attention Strip (`Plan`).
- **UI Clarity & Bug Fixes:**
  - Unified filter counts across `Projects`, `Focus`, `Plan`, and milestone headers (`Needs you` vs calm `GM review` pill — counts sum cleanly to `All`).
  - Cleaned `ReviewDrawer` & `ApprovalEvidenceView`: localized chips, calm `cc-gm-shield-banner`, removed `Critic: يحتاج قرارك` contradiction on GM/HOLD items, moved manual `Override approve (Done)` into `⋯`, humanized text in both card & drawer with expanded jargon stripping (`SwiftPM`, `Capacitor`, `EPERM`, `AASA 404`), enabled `Preview` for `.json`/code/report files regardless of attachment kind, collapsed `> 3` technical files in drawer, and improved mixed Arabic/English `BiDi` via `resolveTextDir`.
  - Fixed live Swarm timer (`getLiveDeskSnapshot`) to measure from active thread start (`createdAt` / `task.updatedAt`) instead of hours-old task creation.
  - Auto-closes remaining subtasks when a task moves to `done` (plus idempotent cleanup on DB open) and keeps `activePct >= 90%` for tasks in `review`.

## 1.0.1 — 2026-12-26

- Added standalone **1-Click Self-Update Bar (`SelfUpdateBar` + `src/server/self-update.ts`)**:
  - Checks `room.sdk.plugins.checkUpdates({ pluginId: "command-center" })` after startup and inside the periodic watchdog sweep (capped at once every 30 min).
  - Applies compatible GitHub releases in-place via `room.sdk.plugins.applyUpdate()` without removing the plugin or losing `data.db`.
  - Automatically yields to `room-plugin-chat-personas`' unified update bar (`window.__ccCpUpdateBarOwner === "chat-personas"`) to prevent duplicate pills.
- Zero `zod` imports in frontend bundle (`hasZod=False`).

## 1.0.0 — 2026-12-26

- Public release hardening:
  - Removed legacy personal migration IDs and generalized fixture/comment references.
  - Added strict path boundary enforcement (`EvidencePathPolicy` + `isSensitiveLocalFile`) to `/evidence-media`, `/evidence-text`, `/preview-image`, and `openEvidenceAsset`.
  - Defaulted fresh installs to English (`en`) with seamless 1-click switch to Arabic (`ar`, RTL, Western `0-9` numerals). Existing databases retain their saved locale.
- Bilingual `EN / AR` & `BiDi` polish:
  - Added English `nameEn` / `descEn` metadata for all `30` awareness sound samples.
  - Localized server `owner-attention` notifications, governance gate reasons, and fallback strings based on active board locale.
  - Added `resolveTextDir()` for proper RTL reading order on Arabic titles prefixed with Latin task codes.
- First-Run Onboarding:
  - Added a 3-step quick-start card when no goals or tasks exist yet.
- Governance & Autonomy:
  - Includes Executive Technical Shield (`reviewLane`: `owner`, `gm_review`, `executive_review`), Critic decimal confidence normalization, and hard `OWNER_GATE_PROTECTED` / `HOLD_OR_INCOMPLETE_BLOCKED` tool guards.
  - Includes Autonomous Blocked-Task Governance & Zero-Restart Shield (`blockedKind`: `gm_dependency_hold` / `gm_recovering` / `owner_hold`) with cooled-down `[GM DEPENDENCY UNBLOCK CHECK]` notifications.
- Portable CLI:
  - Added `room-cli command-center defaults` and `apply-defaults --file <path>` for clean setup mirroring.
