import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from 'electron';
import {
  canMemberAccessBot,
  resolveMemberPermittedSpaces,
  type AccessContext,
  type SpaceId,
} from '@family-orca/shared';
import { AccessDeniedError, FamilyOrcaHub } from '@family-orca/core';
import type { HubBootstrapState } from '../shared/ipc.js';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let hub: FamilyOrcaHub | null = null;
let hubAddress = { host: '127.0.0.1', port: 4848, url: 'http://127.0.0.1:4848', wsUrl: 'ws://127.0.0.1:4848/ws' };
let isQuitting = false;

function resolveTemplatesDir(): string {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'templates', 'bots'),
    path.resolve(__dirname, '../../../../templates/bots'),
    path.resolve(process.cwd(), '../../templates/bots'),
    path.resolve(process.cwd(), 'templates/bots'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[1]!;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'Family Orca — Household AI Hub',
    backgroundColor: '#0f172a',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.on('close', (event) => {
    // Host mode: keep embedded hub alive in tray/menu bar when closing the window
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

function setupTray(): void {
  try {
    // Lightweight inline 16x16 PNG stub for System Tray (Windows) / Menu Bar (macOS)
    const icon = nativeImage.createEmpty();
    tray = new Tray(icon);
    tray.setToolTip(`Family Orca Hub (${hubAddress.url})`);

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Open Family Orca',
        click: () => {
          if (!mainWindow) createWindow();
          mainWindow?.show();
          mainWindow?.focus();
        },
      },
      {
        label: `Embedded Hub: ${hubAddress.host}:${hubAddress.port}`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Quit Family Orca Hub',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => {
      if (!mainWindow) createWindow();
      mainWindow?.show();
    });
  } catch {
    // Gracefully skip tray setup in headless environments
    tray = null;
  }
}

function requireHub(): FamilyOrcaHub {
  if (!hub) {
    throw new Error('Embedded Family Orca Hub is not initialized.');
  }
  return hub;
}

function buildContext(memberId: string, botId: string, spaceId: SpaceId): AccessContext {
  const engine = requireHub();
  const member = engine.repository.getMember(memberId);
  if (!member) {
    throw new Error(`Unknown member "${memberId}".`);
  }
  const bot = engine.botLoader.loadBot(botId).manifest;
  return { member, bot, activeSpace: spaceId };
}

function registerIpcHandlers(): void {
  ipcMain.handle(
    'hub:getBootstrapState',
    async (_event, requestedMemberId?: string, requestedSpaceId?: SpaceId): Promise<HubBootstrapState> => {
      const engine = requireHub();
      const rawMembers = engine.repository.listMembers();
      const members = rawMembers.map((m) => ({
        ...m,
        effectivePermittedSpaces: resolveMemberPermittedSpaces(m),
      }));
      const spaces = engine.repository.listSpaces();

      const activeMember =
        members.find((m) => m.id === requestedMemberId) ?? members[0]!;
      const activeSpaceId: SpaceId =
        requestedSpaceId && activeMember.effectivePermittedSpaces.includes(requestedSpaceId)
          ? requestedSpaceId
          : (activeMember.effectivePermittedSpaces[0] ?? 'family:shared');

      const bots = engine.botLoader.loadAllBots().map((ws) => {
        const decision = canMemberAccessBot(activeMember, ws.manifest);
        return {
          manifest: ws.manifest,
          accessible: decision.allowed,
          effectiveSpaces: decision.effectiveSpaces,
          reason: decision.reason,
        };
      });

      return {
        hubUrl: hubAddress.url,
        wsUrl: hubAddress.wsUrl,
        dataDir: engine.dataDir,
        members,
        spaces,
        activeMemberId: activeMember.id,
        activeSpaceId,
        bots,
      };
    }
  );

  ipcMain.handle('hub:getBotWorkspace', async (_event, memberId: string, botId: string) => {
    const engine = requireHub();
    const member = engine.repository.getMember(memberId);
    if (!member) throw new Error(`Unknown member "${memberId}".`);
    const workspace = engine.botLoader.loadBot(botId);
    const access = canMemberAccessBot(member, workspace.manifest);
    if (!access.allowed) {
      throw new AccessDeniedError(access.reason, { actorMemberId: memberId, botId });
    }
    return workspace;
  });

  ipcMain.handle(
    'hub:updateBotMemory',
    async (_event, memberId: string, botId: string, memoryMd: string) => {
      const engine = requireHub();
      const member = engine.repository.getMember(memberId);
      if (!member || member.role !== 'parent') {
        throw new AccessDeniedError('Editing bot MEMORY.md requires a parent profile.', {
          actorMemberId: memberId,
          botId,
        });
      }
      return engine.botLoader.updateMemoryMd(botId, memoryMd);
    }
  );

  ipcMain.handle(
    'hub:listItems',
    async (_event, memberId: string, botId: string, spaceId: SpaceId) => {
      const engine = requireHub();
      const ctx = buildContext(memberId, botId, spaceId);
      return engine.repository.listItems(ctx);
    }
  );

  ipcMain.handle(
    'hub:approveNeedsYou',
    async (
      _event,
      memberId: string,
      botId: string,
      spaceId: SpaceId,
      itemId: string,
      optionId: string,
      verifiedWithPin: boolean
    ) => {
      const engine = requireHub();
      const ctx = buildContext(memberId, botId, spaceId);
      return engine.repository.resolveNeedsYouAsk(ctx, itemId, optionId, { verifiedWithPin });
    }
  );

  ipcMain.handle(
    'hub:listMessages',
    async (_event, memberId: string, botId: string, spaceId: SpaceId) => {
      const engine = requireHub();
      const ctx = buildContext(memberId, botId, spaceId);
      return engine.repository.listMessages(ctx);
    }
  );

  ipcMain.handle(
    'hub:sendMessage',
    async (_event, memberId: string, botId: string, spaceId: SpaceId, content: string) => {
      const engine = requireHub();
      const ctx = buildContext(memberId, botId, spaceId);
      return engine.sendUserMessageAndReply(ctx.member, ctx.bot, ctx.activeSpace, content);
    }
  );

  ipcMain.handle(
    'hub:listMemories',
    async (_event, memberId: string, botId: string, spaceId: SpaceId) => {
      const engine = requireHub();
      const ctx = buildContext(memberId, botId, spaceId);
      return engine.repository.listMemoryEntries(ctx);
    }
  );

  ipcMain.handle(
    'hub:addMemory',
    async (
      _event,
      memberId: string,
      botId: string,
      spaceId: SpaceId,
      title: string,
      content: string
    ) => {
      const engine = requireHub();
      const ctx = buildContext(memberId, botId, spaceId);
      return engine.repository.addMemoryEntry(ctx, { title, content });
    }
  );
}

app.whenReady().then(async () => {
  hub = new FamilyOrcaHub({
    templatesDir: resolveTemplatesDir(),
    host: '127.0.0.1',
    port: 4848,
    seedDemo: true,
  });

  try {
    hubAddress = await hub.start();
  } catch {
    // Fallback to an ephemeral port if 4848 is already taken
    hub = new FamilyOrcaHub({
      templatesDir: resolveTemplatesDir(),
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
    });
    hubAddress = await hub.start();
  }

  registerIpcHandlers();
  setupTray();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      mainWindow?.show();
    }
  });
});

app.on('before-quit', async () => {
  isQuitting = true;
  if (hub) {
    await hub.stop();
    hub = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !tray) {
    app.quit();
  }
});
