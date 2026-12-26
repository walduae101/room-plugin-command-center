# Command Center (`room-plugin-command-center`) `v1.0.0`

An autonomous Executive GM mission board for **Cloudroom** (`>=221.0`, Plugin SDK `>=0.6.65`). Coordinate all projects through one persistent Executive GM, track honest progress backed by factual evidence, run automatic Swarms, and shield non-technical owners from routine engineering noise.

## Highlights

- **Single Executive GM + Operational Project GMs:** One persistent GM chat coordinates milestones, tasks, subtasks, and dynamic project-scoped specialist agents (hired and auto-retired cleanly when tasks/milestones finish).
- **3 Autonomy Modes (per project):**
  - `Supervised` — Owner approves every step and retries blocked tasks manually.
  - `Autopilot + Gates` — AI Critic auto-approves verified internal work within the configured risk cap; higher-risk tasks pause for approval.
  - `Full Autonomous` — Executive Technical Shield & Zero-Restart Shield keep internal reviews, `HOLD` items, and routine dependency holds under GM supervision without interrupting the owner.
- **5 Exclusive Owner Gates:** Even in `Full Autonomous`, GM tools are hard-blocked (`OWNER_GATE_PROTECTED`) from bypassing:
  1. Financial spend / billing
  2. Live public / store releases
  3. Physical hardware / signing keys / `2FA`
  4. Legal or licensing decisions
  5. Final launch sign-off
- **Zero-Restart Blocked-Task Shield:** Intentional dependency holds stay out of the **Now** badge inside a calm collapsible **Under GM Watch** drawer. When sibling tasks or milestones finish, GM automatically receives a cooled-down (`5 min`) `[GM DEPENDENCY UNBLOCK CHECK]` to unblock and resume ready work.
- **Rich Evidence Previews & Safe Path Boundaries:** Inline image gallery with Lightbox, HTTP `206` streaming video preview, sandboxed report viewer, and Explorer/Finder reveal — strictly constrained to registered project roots, plugin references, and recorded evidence attachments while blocking sensitive secret files (`.env`, `*.pem`, `*.key`, `id_rsa`, `cloudroom.db`, etc.).
- **Bilingual (`EN / AR`) with Western Numerals (`0-9`):** Full English & Arabic UI, server notifications, `resolveTextDir()` mixed-script `BiDi` handling, and `30` studio-tuned awareness sound samples (`10` approval, `10` escalation, `10` milestone) with cross-plugin deduplication.
- **First-Run Onboarding:** Fresh empty boards display a calm 3-step quick start instead of a blank screen.

## Installation

### Direct Install in Cloudroom Desktop (Recommended)

1. Open **Plugins** in Cloudroom Desktop.
2. Click the download icon (**Install plugin from a link**).
3. Paste:
   ```text
   https://github.com/walduae101/room-plugin-command-center
   ```
4. Click **Install**. Cloudroom compiles the plugin locally from source using its built-in toolchain.

### Install via CLI

Track `main`:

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

> **Optional Companion:** Works standalone or alongside `room-plugin-chat-personas` (shared cross-plugin audio deduplication bus `cc-cp-sound-bus:v1`).

## Switching Language (English / Arabic)

Fresh installs start in **English (`LTR`)** and switch instantly between English and Arabic (`RTL` with Western `0-9` numerals) with no restart required:

1. **Header bar:** Click the 1-click **`EN / عربي`** button right beside the notification bell and **GM Chat**.
2. **Settings tab:** Choose **`English (LTR)`** or **`العربية (RTL)`** under **Interface language**.
3. **More menu (`⋯`):** Click **`Switch to English`** / **`التبديل للعربية`**.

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
```

## Security & Data Storage

- All board state lives locally in SQLite (`<dataDir>/plugins/command-center/data.db`).
- No telemetry or third-party cloud endpoints are embedded in this plugin.
- Local media/report endpoints (`/evidence-media`, `/evidence-text`, `/preview-image`) require `{ auth: "local" }`, block sensitive secret/key basenames, reject UNC/relative/null-byte paths, sandbox SVGs (`Content-Security-Policy: sandbox`), and enforce registered project/evidence path boundaries.

## Development & Verification

```sh
npm run typecheck
npm test
npm run build
```

---

## البدء السريع (العربية)

لوحة قيادة تنفيذية موحّدة لـ **Cloudroom** تدير جميع مشاريعك عبر مدير عام تنفيذي واحد (`Executive GM`) مع أسراب تلقائية، وحوكمة تحجب المراجعة التقنية والانتظار المقصود عنك حتى لا تصلك إلا بوابات المالك الـ `5` الحصرية.

- **التثبيت المباشر من Cloudroom Desktop:** افتح **Plugins** ثم أيقونة التحميل (**Install plugin from a link**)، والصق الرابط `https://github.com/walduae101/room-plugin-command-center` واضغط **Install**.
- **التثبيت عبر CLI:** `room-cli plugin install https://github.com/walduae101/room-plugin-command-center --yes` (أو متابعة إصدارات `v1.x`: `room-cli plugin install git:https://github.com/walduae101/room-plugin-command-center.git@semver:^1.0.0 --yes`).
- **تبديل اللغة الفوري (`EN / AR`):** ابدأ من الإنجليزية (`LTR`) أو بدّل فوراً إلى العربية (`RTL` بأرقام غربية `0-9`) بنقرة واحدة عبر زر **`EN / عربي`** في الشريط العلوي، أو من تبويب **الإعدادات -> لغة الواجهة**، أو من قائمة **`⋯`**.
- **اللغة والأرقام:** دعم كامل للعربية (`RTL`) والإنجليزية (`LTR`) مع أرقام غربية (`0-9`) فقط و`30` نغمة تنبيه استوديوية قابلة للتخصيص.

## License

MIT
