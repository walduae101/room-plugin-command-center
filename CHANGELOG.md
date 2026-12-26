# Changelog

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
