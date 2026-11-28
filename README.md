# Family Orca

**Family Orca** is an all-in-one desktop Family OS hub powered by **Tauri v2 + Vite + React + TypeScript + pnpm workspaces** alongside an embedded local `@family-orca/core` Node engine.

Install one lightweight native desktop app on a **Windows** (NSIS/MSI) or **macOS** (DMG/app) home computer to run the embedded SQLite WAL database, multi-bot workspace engine, 4-layer zero-leakage access controls, and local HTTP/WebSocket hub—no Ubuntu server, no Docker, and no external Postgres/Redis required.

## Workspace Layout

```text
family-orca/
├── package.json              # Root pnpm workspace scripts
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── docs/
│   └── architecture.md       # Tauri v2 desktop hub architecture, 4-layer ACL invariants, starter bots
├── packages/
│   ├── shared/               # Zod schemas, domain types, pure ACL & risk-tier policy evaluator
│   └── core/                 # Embedded hub: node:sqlite WAL DB, Space-Scoped Policy Repository,
│                             # Bot workspace loader (bot.yaml/SOUL.md/MEMORY.md), HTTP/WS server
├── apps/
│   └── desktop/              # Tauri v2 Rust shell (src-tauri/) + Vite + React + TypeScript UI
└── templates/
    └── bots/                 # Starter bots: scheduler, home-chef, household-cfo, tutor, home-ops
```

## Prerequisites

- **Node.js >= 22.14.0** (Node 24 recommended; uses built-in `node:sqlite` with WAL mode—no `node-gyp` or native C++ build toolchain needed on Windows or macOS).
- **Rust & Cargo** (e.g. `rustc 1.85+`) for the Tauri v2 native desktop shell (`apps/desktop/src-tauri/`).
- **pnpm 9.x** (bundled via Node's `corepack`—run `corepack enable` or use `corepack pnpm ...` directly if `pnpm` is not globally installed).

## Getting Started

```bash
# 1. Install dependencies
corepack pnpm install

# 2. Typecheck all TypeScript workspaces
corepack pnpm typecheck

# 3. Run TypeScript unit & ACL zero-leakage tests
corepack pnpm test

# 4. Build shared, core, and desktop Vite frontend
corepack pnpm build

# 5. Check & test the Tauri v2 Rust crate
corepack pnpm cargo:check
corepack pnpm cargo:test

# 6. Run the full Tauri v2 desktop app in dev mode
corepack pnpm dev
```

You can also run the local `@family-orca/core` HTTP/WS hub standalone alongside the Vite frontend:

```bash
corepack pnpm hub
corepack pnpm dev:web
```

### Packaging Native Desktop Installers (Windows NSIS/MSI & macOS DMG/App)

```bash
corepack pnpm package:desktop
```

## Architecture Highlights

- **Zero-Leakage Space Isolation**: Every repository query requires a typed `AccessContext` (`member`, `bot`, `activeSpace`) and enforces:
  ```text
  EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace
  ```
- **Inter-Bot `on_behalf_of` Guardrails**: Bot-to-bot handoffs carry the initiating family member's identity so a child or teen cannot proxy-query a parents-only bot like `household-cfo`.
- **Action Risk Tiers (T0–T3)**:
  - **T0**: Read / Draft (immediate)
  - **T1**: Reversible Write + 1-Tap Undo
  - **T2**: Parent `Needs You` Approval Card (`parents:either` or `member:<id>`)
  - **T3**: Biometric/PIN + Dual-Parent Confirmation (`parents:both`) for smart locks or financial actions
- **Portable Data Folder**: Household data (`household.db`, `bots/*/bot.yaml`, `SOUL.md`, `MEMORY.md`) lives in `~/.family-orca/`.

See [docs/architecture.md](docs/architecture.md) for the complete system design.
