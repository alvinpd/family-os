# Family Orca

**Family Orca** is an all-in-one desktop Family OS hub built on the same cross-platform stack as [`stablyai/orca`](https://github.com/stablyai/orca): **Electron + `electron-vite` + `electron-builder` + React + TypeScript + pnpm workspaces**.

Install one desktop app on a **Windows** or **macOS** home computer to run the embedded database, multi-bot workspace engine, 4-layer zero-leakage access controls, and local HTTP/WebSocket hub—no Ubuntu server, no Docker, and no external Postgres/Redis required.

## Workspace Layout

```text
family-orca/
├── package.json              # Root pnpm workspace scripts
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── docs/
│   └── architecture.md       # Desktop hub architecture, 4-layer ACL invariants, starter bots
├── packages/
│   ├── shared/               # Zod schemas, domain types, pure ACL & risk-tier policy evaluator
│   └── core/                 # Embedded hub: node:sqlite WAL DB, Space-Scoped Policy Repository,
│                             # Bot workspace loader (bot.yaml/SOUL.md/MEMORY.md), HTTP/WS server
├── apps/
│   └── desktop/              # Electron main + preload + React renderer (Windows NSIS & macOS DMG)
└── templates/
    └── bots/                 # Starter bots: scheduler, home-chef, household-cfo, tutor, home-ops
```

## Prerequisites

- **Node.js >= 22.14.0** (Node 24 recommended; uses built-in `node:sqlite` with WAL mode—no `node-gyp` or native C++ build toolchain needed on Windows or macOS).
- **pnpm 9.x** (bundled via Node's `corepack`—run `corepack enable` or use `corepack pnpm ...` directly if `pnpm` is not globally installed).

## Getting Started

```bash
# 1. Install dependencies (use `corepack pnpm` if global `pnpm` is not enabled)
corepack pnpm install

# 2. Typecheck all workspaces
corepack pnpm typecheck

# 3. Run unit & ACL zero-leakage tests
corepack pnpm test

# 4. Build shared, core, and Electron desktop bundles
corepack pnpm build

# 5. Launch the Family Orca desktop app in dev mode
corepack pnpm dev
```

### Packaging Desktop Installers

```bash
# Windows NSIS installer (.exe)
corepack pnpm package:win

# macOS Universal DMG (.dmg)
corepack pnpm package:mac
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
