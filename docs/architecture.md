# Family Orca — Architecture & Security Invariants

## 1. All-in-One Desktop Hub Architecture (Tauri v2)

Family Orca eliminates self-hosting complexity by shipping a single lightweight native **Tauri v2** desktop application for **Windows (NSIS / MSI)** and **macOS (DMG / .app)** that manages the local `@family-orca/core` household hub.

```text
┌────────────────────────────────────────────────────────────────────┐
│                  Family Orca Desktop App (Tauri v2)                │
│                                                                    │
│  ┌──────────────────────────────┐   ┌────────────────────────────┐ │
│  │  React + Vite UI (WebView)   │   │  Rust Shell (src-tauri/)   │ │
│  │  - Fast Profile Switcher     │◄─►│  - Tauri IPC Commands      │ │
│  │  - Spaces & Bot Roster       │IPC│  - System Tray / Menu Bar  │ │
│  │  - Items & Needs You Cards   │   │  - Hub Sidecar Lifecycle   │ │
│  │  - SOUL.md / MEMORY.md view  │   │    (spawn / health / stop) │ │
│  └──────────────┬───────────────┘   └─────────────┬──────────────┘ │
└─────────────────┼─────────────────────────────────┼────────────────┘
                  │ HTTP + WebSocket (127.0.0.1)    │ Managed process
                  ▼                                 ▼
         ┌───────────────────────────────────────────────────┐
         │              @family-orca/core (Local Hub)        │
         │  • PolicyRepository (EffectiveSpaces ACL)         │
         │  • SQLite WAL (node:sqlite, ~/.family-orca/)      │
         │  • BotWorkspaceLoader (bot.yaml/SOUL.md/MEMORY.md)│
         │  • Local HTTP + WS Hub (127.0.0.1 / optional LAN) │
         └───────────────────────────────────────────────────┘
```

### Runtime Modes
1. **Host Mode (Primary Windows PC or Mac)**: Runs the Tauri v2 desktop UI alongside the managed `@family-orca/core` local hub process. Stays alive in the **Windows System Tray / macOS Menu Bar** when the window closes and stores all state in `~/.family-orca/`.
2. **Client Mode (Phase 2)**: Other household laptops connect via QR pairing; phones install the built-in Mobile PWA over LAN or Tailscale HTTPS; kitchen tablets lock into Kiosk mode (`family:shared` only).

### Embedded Storage Choice (`node:sqlite`)
Family Orca uses Node's built-in `node:sqlite` (`DatabaseSync`) with **WAL mode** (`PRAGMA journal_mode = WAL`) behind a clean adapter interface. This gives zero-dependency, single-file durability (`~/.family-orca/household.db`) across Windows and macOS without `node-gyp` / native C++ rebuild fragility.

---

## 2. 4-Layer Zero-Leakage Access Control Model

Prompt instructions alone are never trusted for privacy. Every data boundary is enforced deterministically in TypeScript and SQL before any context reaches an LLM.

### Layer 1: Identity & Role Ceilings
Every household member has a role (`parent`, `adult`, `teen`, `child`, `kiosk`):
- **Fast Profile Switcher**: Parents and private profiles can require PIN/Biometric unlock; idle timeouts return shared devices to `family:shared`.
- **Hard Role Ceilings**:
  - `kiosk` is strictly locked to `family:shared`.
  - `child` and `teen` can **never** hold `family:parents` clearance, even if misconfigured.
  - `member:<id>:private` is strictly bound to `member.id === <id>`; even another parent cannot access a spouse's private space.

### Layer 2: Space Tagging
Every database row (`items`, `item_comments`, `messages`, `memory_entries`) is tagged with a `space_id`:
- `family:shared` — Household-wide calendar, meals, chores, home status
- `family:parents` — Finances, bills, sensitive household admin, adult logistics
- `kids:study` — Supervised homework & Socratic tutoring space
- `member:<id>:private` — Individual private notes and drafts
- `custom:<slug>` — Optional household-defined spaces (e.g. `custom:vacation-2026`)

### Layer 3: Pre-LLM EffectiveSpaces Enforcement
Every query in `PolicyRepository` requires an `AccessContext` (`{ member, bot, activeSpace }`) and evaluates:

```text
EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace
```

- If `EffectiveSpaces` is empty, `PolicyRepository` throws `AccessDeniedError` and records a `denied` audit entry.
- Every SQL query binds `WHERE space_id IN (?, ...)` using only `EffectiveSpaces`.
- Even when a parent chats with a shared bot in `family:shared`, `ActiveChatSpace` ensures `family:parents` and `member:<id>:private` rows are excluded from context so private facts cannot accidentally leak into shared conversations.

### Layer 4: Inter-Bot Handoffs & Action Risk Tiers
- **`on_behalf_of` Propagation**: Inter-bot handoffs (`InterBotEnvelope`) require explicit allowlisting in `bot.yaml` (`handoffs.can_message`), hop depth limits, and re-verification of `canMemberAccessBot(on_behalf_of, targetBot)`. A child talking to `home-chef` or `scheduler` can never proxy-query `household-cfo`.
- **Connector Scope Attenuation**: Connectors declared in `bot.yaml` specify exact scopes and attenuation rules (e.g. `work_calendar: freebusy_only`, `smart_locks: tier3_parents_only`).
- **Action Risk Tiers (0–3)**:
  - **Tier 0 (Read / Draft)**: Executes immediately without approval.
  - **Tier 1 (Reversible Write)**: Executes for permitted members with 1-tap undo metadata.
  - **Tier 2 (Needs You Approval)**: Creates a targeted `NeedsYouAsk` approval card (`parents:either` or `member:<id>`).
  - **Tier 3 (Critical / Security / Financial)**: Requires PIN/Biometric verification and/or dual-parent approval (`parents:both`); permanently blocked for `child`, `teen`, and `kiosk`.

---

## 3. Starter Family Bots (`templates/bots/`)

Each bot is stored as transparent, inspectable files in `~/.family-orca/bots/<bot-id>/` (`bot.yaml`, `SOUL.md`, `MEMORY.md`, `skills/`):

| Bot ID | Max Clearance | Allowed Members | Key Guardrails |
| :--- | :--- | :--- | :--- |
| `scheduler` | `family:shared` | All members | Work calendars attenuated to `freebusy_only`; family events T1 reversible |
| `home-chef` | `family:shared` | All members | Meal planning & grocery lists (T1); online grocery orders require T2 parent approval |
| `household-cfo` | `family:parents` | Parents only | Budget & bill tracking; transfers/payments strictly T2/T3 with PIN & dual-parent caps |
| `tutor` | `family:shared`, `kids:study` | All members | Socratic hints only — never writes final homework answers or essays |
| `home-ops` | `family:shared` | All members | Lights/thermostat T1; door locks & security arm/disarm strictly T3 parents-only |
