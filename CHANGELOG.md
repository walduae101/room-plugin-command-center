# Changelog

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
