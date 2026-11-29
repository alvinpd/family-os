import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ArtifactAddItemsInputSchema,
  ArtifactCreateInputSchema,
  ArtifactKindSchema,
  ArtifactUpdateInputSchema,
  ArtifactUpdateItemInputSchema,
  CalendarEventCategorySchema,
  CalendarEventCreateInputSchema,
  CalendarEventUpdateInputSchema,
  ChildLimitsUpdateInputSchema,
  ConfigurableProviderNameSchema,
  ConnectorConfigInputSchema,
  ConnectorIdSchema,
  HostSecuritySettingsSchema,
  PairingInviteCreateInputSchema,
  PinSchema,
  SpaceIdSchema,
  SuggestionStatusSchema,
  VaultUploadInputSchema,
  canMemberAccessBot,
  resolveMemberPermittedSpaces,
  type AccessContext,
  type AutomationCreateInput,
  type AutomationUpdateInput,
  type BotManifest,
  type CalendarEvent,
  type FamilyMember,
  type HostSessionStatus,
  type KioskElevationStatus,
  type NetworkSettings,
  type PairedDevice,
  type RealtimeEvent,
  type RealtimeEventType,
  type SpaceId,
} from '@family-os/shared';
import type { AutomationEngine } from '../automations/automation-engine.js';
import type { HubEventBus } from '../automations/event-bus.js';
import type { LookAroundRunner } from '../automations/look-around.js';
import type { BackupManager } from '../backup/backup-manager.js';
import { BackupIntegrityError } from '../backup/backup-manager.js';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import type { BotRunner, BotRunnerEventSink } from '../bots/bot-runner.js';
import { computeCalendarConflicts } from '../calendar/conflicts.js';
import type { ConnectorGateway } from '../connectors/connector-gateway.js';
import type { KioskManager } from '../kiosk/kiosk-manager.js';
import { PrivacyBlockedError } from '../llm/llm-router.js';
import type { InterBotOrchestrator } from '../orchestration/inter-bot-orchestrator.js';
import {
  PairingManager,
  UnauthorizedError,
  detectLanIpv4,
} from '../pairing/pairing-manager.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SecretStore } from '../secrets/secret-store.js';
import {
  PinAuthManager,
  PinLockedError,
  PinRequiredError,
} from '../security/pin-auth-manager.js';
import {
  SupervisionLimitError,
  SupervisionManager,
} from '../security/supervision-manager.js';
import type { EncryptedVault } from '../vault/encrypted-vault.js';
import type { LocalFolderWatcher } from '../vault/folder-watcher.js';

export interface HubServerOptions {
  host?: string;
  port?: number;
  dataDir: string;
  staticDir?: string;
}

export type HubEvent = RealtimeEvent;

interface AuthenticatedRequest {
  member: FamilyMember;
  device?: PairedDevice;
  authMode: 'bearer' | 'loopback';
  hostSession?: HostSessionStatus;
  sessionLocked?: boolean;
  originalMember?: FamilyMember;
  hasFreshPin?: boolean;
  hostSessionToken?: string;
  kioskElevation?: KioskElevationStatus;
  kioskElevationToken?: string;
}

interface WsClientSession {
  socket: WebSocket;
  member: FamilyMember;
  deviceId?: string;
  authMode: 'bearer' | 'loopback';
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

function extractBearerToken(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

export class HubServer implements BotRunnerEventSink {
  private host: string;
  private readonly requestedPort: number;
  private readonly dataDir: string;
  private readonly staticDir?: string;
  private readonly startedAt = Date.now();
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly wsSessions = new Map<WebSocket, WsClientSession>();
  private boundPort = 0;
  private botRunner: BotRunner | null = null;
  private phase3: {
    automationEngine: AutomationEngine;
    lookAroundRunner: LookAroundRunner;
    vault: EncryptedVault;
    folderWatcher: LocalFolderWatcher;
    connectorGateway: ConnectorGateway;
    orchestrator: InterBotOrchestrator;
    eventBus: HubEventBus;
  } | null = null;
  private phase4: {
    pinAuthManager: PinAuthManager;
    supervisionManager: SupervisionManager;
    kioskManager: KioskManager;
    backupManager: BackupManager;
    clock?: () => Date;
  } | null = null;

  constructor(
    private readonly repository: PolicyRepository,
    private readonly botLoader: BotWorkspaceLoader,
    private readonly secretStore: SecretStore,
    private readonly pairingManager: PairingManager,
    options: HubServerOptions
  ) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 4848;
    this.dataDir = options.dataDir;
    this.staticDir = options.staticDir;
  }

  attachBotRunner(runner: BotRunner): void {
    this.botRunner = runner;
  }

  attachPhase3Services(services: {
    automationEngine: AutomationEngine;
    lookAroundRunner: LookAroundRunner;
    vault: EncryptedVault;
    folderWatcher: LocalFolderWatcher;
    connectorGateway: ConnectorGateway;
    orchestrator: InterBotOrchestrator;
    eventBus: HubEventBus;
  }): void {
    this.phase3 = services;
  }

  attachPhase4Services(services: {
    pinAuthManager: PinAuthManager;
    supervisionManager: SupervisionManager;
    kioskManager: KioskManager;
    backupManager: BackupManager;
    clock?: () => Date;
  }): void {
    this.phase4 = services;
  }

  get address(): { host: string; port: number; url: string; wsUrl: string } {
    const port = this.boundPort || this.requestedPort;
    const displayHost = this.host === '0.0.0.0' ? '127.0.0.1' : this.host;
    return {
      host: this.host,
      port,
      url: `http://${displayHost}:${port}`,
      wsUrl: `ws://${displayHost}:${port}/ws`,
    };
  }

  getNetworkSettings(): NetworkSettings {
    const lanSharingEnabled = this.host !== '127.0.0.1';
    const port = this.boundPort || this.requestedPort;
    const lanIp = detectLanIpv4();
    const pairingHost = lanSharingEnabled && lanIp ? lanIp : '127.0.0.1';

    return {
      lanSharingEnabled,
      host: this.host,
      port,
      bindMode: lanSharingEnabled ? 'lan' : 'local-only',
      lanIp,
      pairingBaseUrl: `http://${pairingHost}:${port}`,
    };
  }

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string }> {
    if (this.httpServer) {
      return this.address;
    }

    await this.bindServer(this.host, this.boundPort || this.requestedPort);
    return this.address;
  }

  private async bindServer(bindHost: string, bindPort: number): Promise<void> {
    this.httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      this.handleWsConnection(socket, req);
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(bindPort, bindHost, () => {
        const addr = this.httpServer!.address() as AddressInfo;
        this.host = bindHost;
        this.boundPort = addr.port;
        resolve();
      });
    });
  }

  async rebindHost(nextHost: '127.0.0.1' | '0.0.0.0'): Promise<NetworkSettings> {
    if (this.host === nextHost) {
      return this.getNetworkSettings();
    }

    const currentPort = this.boundPort || this.requestedPort;
    if (this.httpServer) {
      await this.stop();
      await this.bindServer(nextHost, currentPort);
    } else {
      this.host = nextHost;
    }

    return this.getNetworkSettings();
  }

  async stop(): Promise<void> {
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.close();
      }
      this.wsSessions.clear();
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
  }

  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void {
    this.broadcast(event);
  }

  /**
   * Space-isolated real-time broadcast.
   *
   * When `event.spaceId` is present, delivers ONLY to authenticated WebSocket clients
   * whose `resolveMemberPermittedSpaces(member)` includes `event.spaceId`.
   * A child or kiosk socket NEVER receives `family:parents` or another member's private events.
   */
  broadcast(event: Omit<HubEvent, 'timestamp'>): void {
    if (!this.wss) return;
    const message = JSON.stringify({
      ...event,
      timestamp: new Date().toISOString(),
    });

    for (const [socket, session] of this.wsSessions.entries()) {
      if (socket.readyState !== WebSocket.OPEN) {
        continue;
      }

      if (event.spaceId) {
        // Recompute permitted spaces cleanly via zero-leakage policy invariant
        const latestMember = this.repository.getMember(session.member.id) ?? session.member;
        const permittedSpaces = resolveMemberPermittedSpaces(latestMember);
        if (!permittedSpaces.includes(event.spaceId)) {
          continue;
        }
      }

      socket.send(message);
    }
  }

  disconnectDeviceSockets(deviceId: string): void {
    for (const [socket, session] of this.wsSessions.entries()) {
      if (session.deviceId === deviceId) {
        socket.close(4401, 'Device revoked');
        this.wsSessions.delete(socket);
      }
    }
  }

  private handleWsConnection(socket: WebSocket, req: http.IncomingMessage): void {
    try {
      const url = new URL(req.url ?? '/ws', `http://127.0.0.1:${this.boundPort || 80}`);
      const auth = this.authenticateRequest(req, url, true);

      const session: WsClientSession = {
        socket,
        member: auth.member,
        deviceId: auth.device?.id,
        authMode: auth.authMode,
      };
      this.wsSessions.set(socket, session);

      socket.on('close', () => {
        this.wsSessions.delete(socket);
      });
      socket.on('error', () => {
        this.wsSessions.delete(socket);
      });

      const readyEvent: HubEvent = {
        type: 'hub:ready',
        payload: {
          host: this.host,
          port: this.boundPort,
          memberId: auth.member.id,
          role: auth.member.role,
          permittedSpaces: resolveMemberPermittedSpaces(auth.member),
          authMode: auth.authMode,
        },
        timestamp: new Date().toISOString(),
      };
      socket.send(JSON.stringify(readyEvent));
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unauthorized';
      socket.close(4401, reason.slice(0, 120));
    }
  }

  private authenticateRequest(
    req: http.IncomingMessage,
    url: URL,
    allowQueryToken = false,
    touchSession = true
  ): AuthenticatedRequest {
    const headerToken = extractBearerToken(req);
    const queryToken = allowQueryToken ? url.searchParams.get('token') : null;
    const token = headerToken ?? queryToken;
    const hostSessionToken =
      typeof req.headers['x-host-session'] === 'string' && req.headers['x-host-session'].trim()
        ? req.headers['x-host-session'].trim()
        : undefined;
    const kioskElevationToken =
      typeof req.headers['x-kiosk-elevation'] === 'string' &&
      req.headers['x-kiosk-elevation'].trim()
        ? req.headers['x-kiosk-elevation'].trim()
        : undefined;

    if (token) {
      const verified = this.pairingManager.authenticateBearerToken(token);
      if (!verified) {
        throw new UnauthorizedError('Invalid or revoked device bearer token.');
      }
      if (verified.member.role === 'kiosk' && kioskElevationToken && this.phase4) {
        const elev = this.phase4.kioskManager.resolveElevation(kioskElevationToken, {
          now: this.phase4.clock?.(),
        });
        if (elev.active && elev.parent) {
          return {
            member: elev.parent,
            device: verified.device,
            authMode: 'bearer',
            hasFreshPin: elev.isPinFresh,
            kioskElevation: elev.elevation,
            kioskElevationToken,
          };
        }
        return {
          member: verified.member,
          device: verified.device,
          authMode: 'bearer',
          kioskElevation: elev.elevation,
          kioskElevationToken,
          sessionLocked: true,
        };
      }
      return {
        member: verified.member,
        device: verified.device,
        authMode: 'bearer',
      };
    }

    // Without a Bearer token, only loopback desktop connections are permitted
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      throw new UnauthorizedError(
        'Device Bearer token required for non-loopback connections.'
      );
    }

    const explicitMemberId =
      (req.headers['x-member-id'] as string | undefined) ??
      url.searchParams.get('memberId') ??
      undefined;
    const memberId = explicitMemberId ?? 'mom';
    const requestedMember = this.repository.getMember(memberId);
    if (!requestedMember) {
      throw new Error(`Unknown member "${memberId}".`);
    }

    // Kiosk profile with time-limited parent elevation token
    if (requestedMember.role === 'kiosk' && kioskElevationToken && this.phase4) {
      const elev = this.phase4.kioskManager.resolveElevation(kioskElevationToken, {
        now: this.phase4.clock?.(),
      });
      if (elev.active && elev.parent) {
        return {
          member: elev.parent,
          authMode: 'loopback',
          hasFreshPin: elev.isPinFresh,
          kioskElevation: elev.elevation,
          kioskElevationToken,
        };
      }
      return {
        member: requestedMember,
        authMode: 'loopback',
        sessionLocked: true,
        kioskElevation: elev.elevation,
        kioskElevationToken,
      };
    }

    // Host session token (PIN step-up & idle auto-lock)
    if (hostSessionToken && this.phase4) {
      const resolved = this.phase4.pinAuthManager.resolveSession(hostSessionToken, {
        expectedKind: 'host',
        touch: touchSession,
        now: this.phase4.clock?.(),
      });

      const matchesRequested =
        !explicitMemberId || (resolved.member && resolved.member.id === explicitMemberId);

      if (resolved.active && resolved.member && matchesRequested) {
        return {
          member: resolved.member,
          authMode: 'loopback',
          hostSession: resolved.session,
          hasFreshPin: resolved.isPinFresh,
          hostSessionToken,
        };
      }

      if (!matchesRequested && !this.phase4.pinAuthManager.hasPin(requestedMember.id)) {
        return {
          member: requestedMember,
          authMode: 'loopback',
        };
      }

      if (!resolved.active && resolved.session.reason === 'idle_timeout') {
        this.broadcast({
          type: 'security.locked',
          spaceId: 'family:shared',
          payload: {
            memberId: resolved.session.memberId,
            reason: resolved.session.reason,
          },
        });
      }

      // Idle-locked, expired, or mismatched PIN profile drops cleanly back to family:shared
      return {
        member: {
          ...requestedMember,
          id: 'kiosk',
          role: 'kiosk',
          allowedSpaces: ['family:shared'],
          isSupervised: true,
        },
        authMode: 'loopback',
        hostSession: resolved.session,
        sessionLocked: true,
        originalMember: requestedMember,
        hostSessionToken,
      };
    }

    // If the requested member has a PIN configured and no host session is attached, clamp to shared
    if (this.phase4?.pinAuthManager.hasPin(requestedMember.id)) {
      return {
        member: {
          ...requestedMember,
          id: 'kiosk',
          role: 'kiosk',
          allowedSpaces: ['family:shared'],
          isSupervised: true,
        },
        authMode: 'loopback',
        hostSession: this.phase4.pinAuthManager.buildLockedStatus(
          requestedMember.id,
          'pin_required'
        ),
        sessionLocked: true,
        originalMember: requestedMember,
      };
    }

    return {
      member: requestedMember,
      authMode: 'loopback',
    };
  }

  private resolveEffectivePinVerified(
    auth: AuthenticatedRequest,
    body: Record<string, unknown>
  ): boolean {
    const p4 = this.phase4;
    if (!p4) {
      return Boolean(body.verifiedWithPin);
    }
    if (p4.pinAuthManager.hasPin(auth.member.id)) {
      const sessionToken = auth.hostSessionToken ?? auth.kioskElevationToken;
      if (typeof body.pin === 'string' && body.pin.trim().length > 0) {
        p4.pinAuthManager.confirmStepUp(auth.member.id, body.pin.trim(), {
          sessionToken,
          now: p4.clock?.(),
        });
        return true;
      }
      return p4.pinAuthManager.isTier3PinFresh(auth.member.id, {
        sessionToken,
        now: p4.clock?.(),
      });
    }
    return Boolean(body.verifiedWithPin);
  }

  private requireParent(auth: AuthenticatedRequest, action: string): FamilyMember {
    if (auth.member.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: auth.member.id,
        action,
        outcome: 'denied',
        riskTier: 2,
        reason: `Parents-only endpoint "${action}" denied for "${auth.member.id}" (${auth.member.role}).`,
      });
      throw new AccessDeniedError(`Action "${action}" is restricted to parents.`, {
        actorMemberId: auth.member.id,
      });
    }
    return auth.member;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-member-id, x-bot-id, x-space-id, x-host-session, x-kiosk-elevation'
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.boundPort || 80}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // Serve built-in Mobile PWA & static desktop bundle for non-API GET requests
    if (method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/api') {
      this.serveStaticPwa(pathname, res);
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    try {
      // -----------------------------------------------------------------------
      // Public Endpoints
      // -----------------------------------------------------------------------

      // GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        const net = this.getNetworkSettings();
        return this.sendJson(res, 200, {
          status: 'ok',
          service: 'family-os-hub',
          version: '0.2.0',
          uptimeMs: Date.now() - this.startedAt,
          host: net.host,
          port: net.port,
          bindMode: net.bindMode,
          lanSharingEnabled: net.lanSharingEnabled,
          lanIp: net.lanIp,
          pairingBaseUrl: net.pairingBaseUrl,
          dataDir: this.dataDir,
        });
      }

      // POST /api/pairing/claim (public single-use invite redemption)
      if (method === 'POST' && pathname === '/api/pairing/claim') {
        const body = await this.readJsonBody(req);
        const code = String(body.code ?? '');
        const deviceLabel =
          typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined;
        const claimed = this.pairingManager.claimInvite(code, deviceLabel);
        return this.sendJson(res, 200, {
          token: claimed.token,
          device: claimed.device,
          member: {
            ...claimed.member,
            effectivePermittedSpaces: resolveMemberPermittedSpaces(claimed.member),
          },
        });
      }

      // -----------------------------------------------------------------------
      // Authenticated Endpoints
      // -----------------------------------------------------------------------

      // GET /api/profiles
      if (method === 'GET' && pathname === '/api/profiles') {
        const auth = this.authenticateRequest(req, url, false, false);
        const allSpaces = this.repository.listSpaces();
        const securitySettings = this.phase4
          ? this.phase4.pinAuthManager.getSecuritySettings()
          : null;

        if (auth.authMode === 'bearer') {
          // Paired mobile devices see only their bound profile & permitted spaces
          const permitted = resolveMemberPermittedSpaces(auth.member);
          const permittedSet = new Set(permitted);
          const pinStatus = this.phase4
            ? this.phase4.pinAuthManager.getPinStatus(auth.member.id)
            : null;
          return this.sendJson(res, 200, {
            authMode: 'bearer',
            authenticatedMemberId: auth.member.id,
            locked: Boolean(auth.sessionLocked),
            device: auth.device ?? null,
            kioskElevation: auth.kioskElevation ?? null,
            securitySettings,
            members: [
              {
                ...auth.member,
                effectivePermittedSpaces: permitted,
                hasPin: pinStatus?.hasPin ?? false,
                lockedUntil: pinStatus?.lockedUntil ?? null,
              },
            ],
            spaces: allSpaces.filter((s) => permittedSet.has(s.id)),
          });
        }

        const members = this.repository.listMembers().map((m) => {
          const pinStatus = this.phase4
            ? this.phase4.pinAuthManager.getPinStatus(m.id)
            : null;
          return {
            ...m,
            effectivePermittedSpaces: resolveMemberPermittedSpaces(m),
            hasPin: pinStatus?.hasPin ?? false,
            lockedUntil: pinStatus?.lockedUntil ?? null,
          };
        });
        return this.sendJson(res, 200, {
          authMode: 'loopback',
          authenticatedMemberId: auth.member.id,
          requestedMemberId: auth.originalMember?.id ?? auth.member.id,
          locked: Boolean(auth.sessionLocked),
          hostSession: auth.hostSession ?? null,
          kioskElevation: auth.kioskElevation ?? null,
          securitySettings,
          device: null,
          members,
          spaces: allSpaces,
        });
      }

      // GET /api/bots
      if (method === 'GET' && pathname === '/api/bots') {
        const auth = this.authenticateRequest(req, url);
        const bots = this.botLoader.loadAllBots();
        const limits = this.phase4
          ? this.phase4.supervisionManager.getLimits(auth.member.id)
          : null;
        const isSupervised = auth.member.role === 'child' || auth.member.role === 'teen';

        const payload = bots
          .map((ws) => {
            const access = canMemberAccessBot(auth.member, ws.manifest);
            const blockedByParentLimit =
              Boolean(
                isSupervised &&
                  limits?.allowedBots !== null &&
                  limits?.allowedBots !== undefined &&
                  !limits.allowedBots.includes(ws.manifest.id)
              );
            const accessible = access.allowed && !blockedByParentLimit;
            return {
              manifest: ws.manifest,
              accessible,
              effectiveSpaces: accessible ? access.effectiveSpaces : [],
              reason: blockedByParentLimit
                ? `Bot "${ws.manifest.id}" is restricted by parent limits for ${auth.member.displayName}.`
                : access.reason,
            };
          })
          .filter(
            (entry) => url.searchParams.get('includeRestricted') === 'true' || entry.accessible
          );

        return this.sendJson(res, 200, { memberId: auth.member.id, bots: payload });
      }

      // GET /api/bots/:botId
      const botMatch = /^\/api\/bots\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'GET' && botMatch) {
        const auth = this.authenticateRequest(req, url);
        const workspace = this.botLoader.loadBot(botMatch[1]!);
        const access = canMemberAccessBot(auth.member, workspace.manifest);
        if (!access.allowed) {
          throw new AccessDeniedError(access.reason, {
            actorMemberId: auth.member.id,
            botId: workspace.manifest.id,
          });
        }
        return this.sendJson(res, 200, {
          ...workspace,
          effectiveSpaces: access.effectiveSpaces,
        });
      }

      // PUT /api/bots/:botId/memory
      const botMemMatch = /^\/api\/bots\/([a-z0-9_-]+)\/memory$/.exec(pathname);
      if (method === 'PUT' && botMemMatch) {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'bots:update_memory');
        const body = await this.readJsonBody(req);
        const updated = this.botLoader.updateMemoryMd(
          botMemMatch[1]!,
          String(body.memoryMd ?? '')
        );
        return this.sendJson(res, 200, updated);
      }

      // GET /api/items
      if (method === 'GET' && pathname === '/api/items') {
        const ctx = this.resolveAccessContext(req, url);
        const items = this.repository.listItems(ctx);
        return this.sendJson(res, 200, { spaceId: ctx.activeSpace, items });
      }

      // POST /api/items
      if (method === 'POST' && pathname === '/api/items') {
        const ctx = this.resolveAccessContext(req, url);
        const body = await this.readJsonBody(req);
        const { item, auditEntry } = this.repository.createItemWithAudit(ctx, {
          title: String(body.title ?? 'Untitled item'),
          summary: typeof body.summary === 'string' ? body.summary : '',
          priority: (body.priority as 'low' | 'normal' | 'high' | 'urgent') ?? 'normal',
          needsYou: (body.needsYou as never) ?? null,
        });
        this.broadcast({
          type: item.status === 'needs_you' ? 'item.needs_you' : 'item.updated',
          spaceId: item.spaceId,
          payload: { action: 'created', item, auditId: auditEntry.id },
        });
        if (item.status === 'needs_you' && item.needsYou && this.phase3?.eventBus) {
          await this.phase3.eventBus.emit('item.needs_you_created', {
            itemId: item.id,
            spaceId: item.spaceId,
            botId: item.botId,
            title: item.title,
            riskTier: item.needsYou.riskTier,
            target: item.needsYou.target,
          });
        }
        return this.sendJson(res, 201, { item, auditId: auditEntry.id });
      }

      // GET /api/items/:itemId/comments
      const commentsMatch = /^\/api\/items\/([a-z0-9_-]+)\/comments$/.exec(pathname);
      if (method === 'GET' && commentsMatch) {
        const ctx = this.resolveAccessContext(req, url);
        const comments = this.repository.listItemComments(ctx, commentsMatch[1]!);
        return this.sendJson(res, 200, { itemId: commentsMatch[1], comments });
      }

      // POST /api/items/:itemId/approve
      const approveMatch = /^\/api\/items\/([a-z0-9_-]+)\/approve$/.exec(pathname);
      if (method === 'POST' && approveMatch) {
        const body = await this.readJsonBody(req);
        const { ctx, auth } = this.resolveAccessContextWithAuth(req, url, body);
        const verifiedWithPin = this.resolveEffectivePinVerified(auth, body);
        const item = this.repository.resolveNeedsYouAsk(
          ctx,
          approveMatch[1]!,
          String(body.optionId ?? ''),
          { verifiedWithPin }
        );
        this.broadcast({
          type: 'item.updated',
          spaceId: item.spaceId,
          payload: { action: 'approved', item },
        });
        return this.sendJson(res, 200, { item });
      }

      // GET /api/memory
      if (method === 'GET' && pathname === '/api/memory') {
        const ctx = this.resolveAccessContext(req, url);
        const q = url.searchParams.get('q');
        const entries = q
          ? this.repository.searchMemoryEntries(ctx, q)
          : this.repository.listMemoryEntries(ctx);
        return this.sendJson(res, 200, { spaceId: ctx.activeSpace, entries });
      }

      // POST /api/memory
      if (method === 'POST' && pathname === '/api/memory') {
        const ctx = this.resolveAccessContext(req, url);
        const body = await this.readJsonBody(req);
        const { entry, auditEntry } = this.repository.addMemoryEntryWithAudit(ctx, {
          title: String(body.title ?? 'Note'),
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        });
        this.broadcast({
          type: 'memory.changed',
          spaceId: entry.spaceId,
          payload: { action: 'created', entry, auditId: auditEntry.id },
        });
        return this.sendJson(res, 201, { entry, auditId: auditEntry.id });
      }

      // GET /api/messages
      if (method === 'GET' && pathname === '/api/messages') {
        const ctx = this.resolveAccessContext(req, url);
        const messages = this.repository.listMessages(ctx);
        return this.sendJson(res, 200, { spaceId: ctx.activeSpace, botId: ctx.bot.id, messages });
      }

      // POST /api/messages
      if (method === 'POST' && pathname === '/api/messages') {
        const ctx = this.resolveAccessContext(req, url);
        const body = await this.readJsonBody(req);
        const message = this.repository.addMessage(ctx, {
          senderType: 'member',
          senderId: ctx.member.id,
          content: String(body.content ?? ''),
        });
        this.broadcast({
          type: 'chat.message',
          spaceId: message.spaceId,
          payload: { botId: ctx.bot.id, spaceId: message.spaceId, message },
        });
        return this.sendJson(res, 201, { message });
      }

      // POST /api/chat (powered by live BotRunner + LlmRouter)
      if (method === 'POST' && pathname === '/api/chat') {
        const ctx = this.resolveAccessContext(req, url);
        const body = await this.readJsonBody(req);
        const content = String(body.content ?? '').trim();
        if (!content) {
          return this.sendJson(res, 400, {
            error: 'Bad Request',
            message: 'Chat message content is required.',
          });
        }
        if (!this.botRunner) {
          throw new Error('BotRunner is not initialized on HubServer.');
        }

        const result = await this.botRunner.runChat({
          member: ctx.member,
          botId: ctx.bot.id,
          activeSpace: ctx.activeSpace,
          content,
          localOnlyOverride:
            typeof body.localOnly === 'boolean' ? body.localOnly : undefined,
        });
        return this.sendJson(res, 201, result);
      }

      // POST /api/audit/:id/undo (1-tap rollback of Tier 1 reversible actions)
      const undoMatch = /^\/api\/audit\/([a-z0-9_-]+)\/undo$/.exec(pathname);
      if (method === 'POST' && undoMatch) {
        const auth = this.authenticateRequest(req, url);
        const result = this.repository.undoAuditAction(auth.member, undoMatch[1]!);

        if (result.spaceId) {
          if (result.resourceType === 'memory') {
            this.broadcast({
              type: 'memory.changed',
              spaceId: result.spaceId,
              payload: {
                action: 'undone',
                memoryId: result.deletedResourceId,
                auditId: result.auditId,
              },
            });
          } else if (result.resourceType === 'artifact') {
            this.broadcast({
              type: 'artifact.updated',
              spaceId: result.spaceId,
              payload: {
                action: 'undone',
                artifactId: result.deletedResourceId,
                artifact: result.artifact,
                auditId: result.auditId,
              },
            });
          } else if (result.resourceType === 'calendar_event') {
            this.broadcast({
              type: 'calendar.updated',
              spaceId: result.spaceId,
              payload: {
                action: 'undone',
                eventId: result.deletedResourceId,
                ...(result.calendarEvent ? { event: result.calendarEvent } : {}),
                auditId: result.auditId,
              },
            });
          } else {
            this.broadcast({
              type: 'item.updated',
              spaceId: result.spaceId,
              payload: {
                action: 'undone',
                itemId: result.deletedResourceId,
                auditId: result.auditId,
              },
            });
          }
        }

        return this.sendJson(res, 200, { undone: true, ...result });
      }

      // -----------------------------------------------------------------------
      // Space-Scoped Household Artifacts REST API
      // -----------------------------------------------------------------------

      // GET /api/artifacts (?spaceId=&kind=)
      if (method === 'GET' && pathname === '/api/artifacts') {
        const auth = this.authenticateRequest(req, url);
        const rawSpace = url.searchParams.get('spaceId');
        const rawKind = url.searchParams.get('kind');
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const kind = rawKind ? ArtifactKindSchema.parse(rawKind) : undefined;
        const artifacts = this.repository.listArtifactsForMember(auth.member, {
          spaceId,
          kind,
        });
        return this.sendJson(res, 200, { artifacts });
      }

      // POST /api/artifacts
      if (method === 'POST' && pathname === '/api/artifacts') {
        const auth = this.authenticateRequest(req, url);
        const body = await this.readJsonBody(req);
        const parsed = ArtifactCreateInputSchema.parse({
          ...body,
          spaceId:
            body.spaceId ??
            (req.headers['x-space-id'] as string | undefined) ??
            url.searchParams.get('spaceId'),
        });
        const { artifact, auditEntry } = this.repository.createArtifactForMember(
          auth.member,
          parsed
        );
        this.broadcast({
          type: 'artifact.updated',
          spaceId: artifact.spaceId,
          payload: { action: 'created', artifact, auditId: auditEntry.id },
        });
        return this.sendJson(res, 201, { artifact, auditId: auditEntry.id });
      }

      // PATCH / DELETE /api/artifacts/:id/items/:itemId
      const artifactItemMatch = /^\/api\/artifacts\/([a-z0-9_-]+)\/items\/([a-z0-9_-]+)$/.exec(
        pathname
      );
      if (artifactItemMatch && method === 'PATCH') {
        const auth = this.authenticateRequest(req, url);
        const body = await this.readJsonBody(req);
        const patch = ArtifactUpdateItemInputSchema.parse(body);
        const result = this.repository.updateArtifactItemForMember(
          auth.member,
          artifactItemMatch[1]!,
          artifactItemMatch[2]!,
          patch
        );
        this.broadcast({
          type: 'artifact.updated',
          spaceId: result.artifact.spaceId,
          payload: {
            action: 'item_updated',
            artifact: result.artifact,
            item: result.item,
            auditId: result.auditEntry.id,
          },
        });
        return this.sendJson(res, 200, {
          artifact: result.artifact,
          item: result.item,
          auditId: result.auditEntry.id,
        });
      }
      if (artifactItemMatch && method === 'DELETE') {
        const auth = this.authenticateRequest(req, url);
        const result = this.repository.deleteArtifactItemForMember(
          auth.member,
          artifactItemMatch[1]!,
          artifactItemMatch[2]!
        );
        this.broadcast({
          type: 'artifact.updated',
          spaceId: result.artifact.spaceId,
          payload: {
            action: 'item_deleted',
            artifact: result.artifact,
            deletedItemId: result.deletedItemId,
            auditId: result.auditEntry.id,
          },
        });
        return this.sendJson(res, 200, {
          artifact: result.artifact,
          deletedItemId: result.deletedItemId,
          auditId: result.auditEntry.id,
        });
      }

      // POST /api/artifacts/:id/items
      const artifactItemsMatch = /^\/api\/artifacts\/([a-z0-9_-]+)\/items$/.exec(pathname);
      if (method === 'POST' && artifactItemsMatch) {
        const auth = this.authenticateRequest(req, url);
        const body = await this.readJsonBody(req);
        const normalizedPayload = Array.isArray(body.items)
          ? { items: body.items }
          : typeof body.text === 'string' && body.text.trim()
            ? {
                items: [
                  {
                    text: body.text.trim(),
                    ...(typeof body.category === 'string' && body.category.trim()
                      ? { category: body.category.trim() }
                      : {}),
                    ...(typeof body.quantity === 'string' && body.quantity.trim()
                      ? { quantity: body.quantity.trim() }
                      : {}),
                  },
                ],
              }
            : body;
        const parsed = ArtifactAddItemsInputSchema.parse(normalizedPayload);
        const result = this.repository.addArtifactItemsForMember(
          auth.member,
          artifactItemsMatch[1]!,
          parsed.items
        );
        if (result.addedItems.length > 0) {
          this.broadcast({
            type: 'artifact.updated',
            spaceId: result.artifact.spaceId,
            payload: {
              action: 'items_added',
              artifact: result.artifact,
              addedItems: result.addedItems.map((i) => i.text),
              dedupedItems: result.dedupedItems,
              auditId: result.auditEntry?.id ?? null,
            },
          });
        }
        return this.sendJson(res, 201, {
          artifact: result.artifact,
          addedItems: result.addedItems,
          dedupedItems: result.dedupedItems,
          auditId: result.auditEntry?.id ?? null,
        });
      }

      // POST /api/artifacts/:id/clear-checked
      const artifactClearMatch = /^\/api\/artifacts\/([a-z0-9_-]+)\/clear-checked$/.exec(
        pathname
      );
      if (method === 'POST' && artifactClearMatch) {
        const auth = this.authenticateRequest(req, url);
        const result = this.repository.clearCheckedArtifactItemsForMember(
          auth.member,
          artifactClearMatch[1]!
        );
        if (result.removedCount > 0) {
          this.broadcast({
            type: 'artifact.updated',
            spaceId: result.artifact.spaceId,
            payload: {
              action: 'checked_cleared',
              artifact: result.artifact,
              removedCount: result.removedCount,
              auditId: result.auditEntry?.id ?? null,
            },
          });
        }
        return this.sendJson(res, 200, {
          artifact: result.artifact,
          removedCount: result.removedCount,
          auditId: result.auditEntry?.id ?? null,
        });
      }

      // GET / PATCH / DELETE /api/artifacts/:id
      const artifactMatch = /^\/api\/artifacts\/([a-z0-9_-]+)$/.exec(pathname);
      if (artifactMatch && method === 'GET') {
        const auth = this.authenticateRequest(req, url);
        const artifact = this.repository.getArtifactForMember(auth.member, artifactMatch[1]!);
        return this.sendJson(res, 200, { artifact });
      }
      if (artifactMatch && method === 'PATCH') {
        const auth = this.authenticateRequest(req, url);
        const body = await this.readJsonBody(req);
        const patch = ArtifactUpdateInputSchema.parse(body);
        const result = this.repository.updateArtifactForMember(
          auth.member,
          artifactMatch[1]!,
          patch
        );
        this.broadcast({
          type: 'artifact.updated',
          spaceId: result.artifact.spaceId,
          payload: {
            action: 'updated',
            artifact: result.artifact,
            auditId: result.auditEntry.id,
          },
        });
        return this.sendJson(res, 200, {
          artifact: result.artifact,
          auditId: result.auditEntry.id,
        });
      }
      if (artifactMatch && method === 'DELETE') {
        const auth = this.authenticateRequest(req, url);
        const result = this.repository.deleteArtifactForMember(
          auth.member,
          artifactMatch[1]!
        );
        this.broadcast({
          type: 'artifact.updated',
          spaceId: result.artifact.spaceId,
          payload: {
            action: 'deleted',
            artifactId: result.artifact.id,
            artifact: result.artifact,
          },
        });
        return this.sendJson(res, 200, { deleted: true, artifactId: result.artifact.id });
      }

      // -----------------------------------------------------------------------
      // Phase 6: Shared Family Calendar REST API & Attenuated Work Free/Busy
      // -----------------------------------------------------------------------

      // GET /api/calendar/events (?from=&to=&spaceId=&memberId=&category=&includeWorkFreeBusy=true)
      if (method === 'GET' && pathname === '/api/calendar/events') {
        const auth = this.authenticateRequest(req, url);
        const rawSpace = url.searchParams.get('spaceId');
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const from = url.searchParams.get('from') ?? undefined;
        const to = url.searchParams.get('to') ?? undefined;
        const memberId = url.searchParams.get('memberId') ?? undefined;
        const rawCategory = url.searchParams.get('category');
        const category = rawCategory
          ? CalendarEventCategorySchema.parse(rawCategory)
          : undefined;
        const rawFreeBusy = url.searchParams.get('includeWorkFreeBusy');
        const includeWorkFreeBusy = rawFreeBusy !== 'false' && rawFreeBusy !== '0';

        const localEvents = this.repository.listCalendarEventsForMember(auth.member, {
          spaceId,
          from,
          to,
          memberId,
          category,
        });

        const workBusyEvents: CalendarEvent[] = [];
        const permittedSpaces = resolveMemberPermittedSpaces(auth.member);
        const filteredMember = memberId ? this.repository.getMember(memberId) : undefined;
        const memberAllowsWorkBlocks =
          !memberId || !filteredMember || filteredMember.role === 'parent';

        if (
          includeWorkFreeBusy &&
          (!spaceId || spaceId === 'family:shared') &&
          (!category || category === 'work_busy') &&
          permittedSpaces.includes('family:shared') &&
          memberAllowsWorkBlocks &&
          this.phase3?.connectorGateway
        ) {
          const schedulerBot = this.botLoader.getManifestMap().get('scheduler');
          if (schedulerBot) {
            const calRes = await this.phase3.connectorGateway.invokeConnectorTool(
              {
                member: auth.member,
                bot: schedulerBot,
                activeSpace: 'family:shared',
              },
              'calendar',
              'list_events',
              { calendar: 'work' },
              { emitEvents: false }
            );

            if (calRes.outcome === 'allowed' && calRes.data && typeof calRes.data === 'object') {
              const rawBlocks =
                (calRes.data as { events?: Array<Record<string, unknown>> }).events ?? [];
              const fromMs = from ? Date.parse(from) : Number.NaN;
              const toMs = to ? Date.parse(to) : Number.NaN;

              rawBlocks.forEach((blk, idx) => {
                const startRaw =
                  typeof blk.start === 'string'
                    ? blk.start
                    : typeof blk.startAt === 'string'
                      ? blk.startAt
                      : '';
                const endRaw =
                  typeof blk.end === 'string'
                    ? blk.end
                    : typeof blk.endAt === 'string'
                      ? blk.endAt
                      : '';
                const startMs = Date.parse(startRaw);
                const endMs = Date.parse(endRaw);
                if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
                  return;
                }
                if (Number.isFinite(fromMs) && endMs <= fromMs) return;
                if (Number.isFinite(toMs) && startMs >= toMs) return;

                const startIso = new Date(startMs).toISOString();
                const endIso = new Date(endMs).toISOString();
                const hash = crypto
                  .createHash('sha1')
                  .update(`${startIso}|${endIso}`)
                  .digest('hex')
                  .slice(0, 6);

                workBusyEvents.push({
                  id: `work_fb_${idx}_${hash}`,
                  spaceId: 'family:shared',
                  title: 'Busy (Work)',
                  startAt: startIso,
                  endAt: endIso,
                  allDay: false,
                  memberIds: [],
                  category: 'work_busy',
                  source: 'work_freebusy',
                  attenuated: true,
                  createdByMemberId: 'system',
                  createdByBotId: 'scheduler',
                  createdAt: startIso,
                  updatedAt: startIso,
                });
              });
            }
          }
        }

        const events = [...localEvents, ...workBusyEvents].sort(
          (a, b) => Date.parse(a.startAt) - Date.parse(b.startAt)
        );
        const conflicts = computeCalendarConflicts(events);
        return this.sendJson(res, 200, { events, conflicts });
      }

      // POST /api/calendar/events
      if (method === 'POST' && pathname === '/api/calendar/events') {
        const auth = this.authenticateRequest(req, url);
        const body = await this.readJsonBody(req);
        const parsed = CalendarEventCreateInputSchema.parse({
          ...body,
          spaceId:
            body.spaceId ??
            (req.headers['x-space-id'] as string | undefined) ??
            url.searchParams.get('spaceId') ??
            'family:shared',
        });
        const { event, auditEntry } = this.repository.createCalendarEventForMember(
          auth.member,
          parsed
        );
        this.broadcast({
          type: 'calendar.updated',
          spaceId: event.spaceId,
          payload: { action: 'created', event, auditId: auditEntry.id },
        });
        return this.sendJson(res, 201, { event, auditId: auditEntry.id });
      }

      // GET / PATCH / DELETE /api/calendar/events/:id
      const calendarEventMatch = /^\/api\/calendar\/events\/([a-z0-9_-]+)$/.exec(pathname);
      if (calendarEventMatch && method === 'GET') {
        const auth = this.authenticateRequest(req, url);
        const event = this.repository.getCalendarEventForMember(
          auth.member,
          calendarEventMatch[1]!
        );
        return this.sendJson(res, 200, { event });
      }
      if (calendarEventMatch && method === 'PATCH') {
        const auth = this.authenticateRequest(req, url);
        const body = await this.readJsonBody(req);
        const patch = CalendarEventUpdateInputSchema.parse(body);
        const { event, auditEntry } = this.repository.updateCalendarEventForMember(
          auth.member,
          calendarEventMatch[1]!,
          patch
        );
        this.broadcast({
          type: 'calendar.updated',
          spaceId: event.spaceId,
          payload: { action: 'updated', event, auditId: auditEntry.id },
        });
        return this.sendJson(res, 200, { event, auditId: auditEntry.id });
      }
      if (calendarEventMatch && method === 'DELETE') {
        const auth = this.authenticateRequest(req, url);
        const result = this.repository.deleteCalendarEventForMember(
          auth.member,
          calendarEventMatch[1]!
        );
        this.broadcast({
          type: 'calendar.updated',
          spaceId: result.event.spaceId,
          payload: {
            action: 'deleted',
            eventId: result.event.id,
            event: result.event,
            auditId: result.auditEntry.id,
          },
        });
        return this.sendJson(res, 200, {
          deleted: true,
          eventId: result.event.id,
          auditId: result.auditEntry.id,
        });
      }

      // GET /api/audit (Parents-only)
      if (method === 'GET' && pathname === '/api/audit') {
        const auth = this.authenticateRequest(req, url);
        const entries = this.repository.listAuditLogs(auth.member);
        return this.sendJson(res, 200, { entries });
      }

      // -----------------------------------------------------------------------
      // Parents-Only Settings, Encrypted Secret Store & Usage Endpoints
      // -----------------------------------------------------------------------

      // GET /api/settings/providers (Parents-only, masked status only — NEVER plaintext)
      if (method === 'GET' && pathname === '/api/settings/providers') {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'settings:providers:list');
        const providers = this.secretStore.listMaskedProviders();
        return this.sendJson(res, 200, { providers });
      }

      // PUT /api/settings/providers/:provider
      const providerMatch = /^\/api\/settings\/providers\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'PUT' && providerMatch) {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'settings:providers:update');
        const provider = ConfigurableProviderNameSchema.parse(providerMatch[1]);
        const body = await this.readJsonBody(req);
        const updated = this.secretStore.setProviderConfig({
          provider,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          baseUrl: typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined,
          defaultModel:
            typeof body.defaultModel === 'string' && body.defaultModel.trim()
              ? body.defaultModel.trim()
              : undefined,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
        });
        this.repository.recordAudit({
          actorMemberId: auth.member.id,
          action: `settings:provider:put:${provider}`,
          outcome: 'allowed',
          riskTier: 2,
          reason: `Updated encrypted provider config for "${provider}".`,
          metadata: { provider, enabled: updated.enabled, baseUrl: updated.baseUrl },
        });
        return this.sendJson(res, 200, { provider: updated });
      }

      // DELETE /api/settings/providers/:provider
      if (method === 'DELETE' && providerMatch) {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'settings:providers:delete');
        const provider = ConfigurableProviderNameSchema.parse(providerMatch[1]);
        const deleted = this.secretStore.deleteProviderConfig(provider);
        this.repository.recordAudit({
          actorMemberId: auth.member.id,
          action: `settings:provider:delete:${provider}`,
          outcome: 'allowed',
          riskTier: 2,
          reason: `Removed encrypted provider config for "${provider}".`,
          metadata: { provider, deleted },
        });
        return this.sendJson(res, 200, { deleted, providers: this.secretStore.listMaskedProviders() });
      }

      // GET /api/settings/network (Parents-only)
      if (method === 'GET' && pathname === '/api/settings/network') {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'settings:network:get');
        return this.sendJson(res, 200, this.getNetworkSettings());
      }

      // PUT /api/settings/network (Parents-only — toggle LAN sharing 127.0.0.1 vs 0.0.0.0)
      if (method === 'PUT' && pathname === '/api/settings/network') {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'settings:network:update');
        const body = await this.readJsonBody(req);
        const lanSharingEnabled = Boolean(body.lanSharingEnabled);
        this.repository.setHubSetting('lan_sharing_enabled', lanSharingEnabled);
        const nextHost = lanSharingEnabled ? '0.0.0.0' : '127.0.0.1';
        const updated = await this.rebindHost(nextHost);
        this.repository.recordAudit({
          actorMemberId: auth.member.id,
          action: 'settings:network:update',
          outcome: 'allowed',
          riskTier: 2,
          reason: `Switched hub network binding to ${updated.bindMode} (${updated.host}).`,
          metadata: { lanSharingEnabled, host: updated.host },
        });
        return this.sendJson(res, 200, updated);
      }

      // GET /api/usage/summary (Parents-only)
      if (method === 'GET' && pathname === '/api/usage/summary') {
        const auth = this.authenticateRequest(req, url);
        const summary = this.repository.getUsageSummary(auth.member);
        return this.sendJson(res, 200, summary);
      }

      // -----------------------------------------------------------------------
      // Parents-Only QR Device Pairing & Management Endpoints
      // -----------------------------------------------------------------------

      // POST /api/pairing/invites
      if (method === 'POST' && pathname === '/api/pairing/invites') {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'pairing:create_invite');
        const body = await this.readJsonBody(req);
        const parsed = PairingInviteCreateInputSchema.parse({
          memberId: body.memberId,
          deviceLabel: body.deviceLabel,
        });
        const net = this.getNetworkSettings();
        const ttlMs =
          typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) && body.ttlMs > 0
            ? body.ttlMs
            : undefined;
        const created = this.pairingManager.createInvite(auth.member, {
          memberId: parsed.memberId,
          deviceLabel: parsed.deviceLabel,
          pairingBaseUrl: net.pairingBaseUrl,
          ttlMs,
        });
        return this.sendJson(res, 201, created);
      }

      // GET /api/pairing/devices
      if (method === 'GET' && pathname === '/api/pairing/devices') {
        const auth = this.authenticateRequest(req, url);
        const devices = this.pairingManager.listDevices(auth.member);
        return this.sendJson(res, 200, { devices });
      }

      // DELETE /api/pairing/devices/:id
      const deviceMatch = /^\/api\/pairing\/devices\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'DELETE' && deviceMatch) {
        const auth = this.authenticateRequest(req, url);
        const deviceId = deviceMatch[1]!;
        const revoked = this.pairingManager.revokeDevice(auth.member, deviceId);
        if (!revoked) {
          return this.sendJson(res, 404, {
            error: 'Not Found',
            message: `Paired device "${deviceId}" not found.`,
          });
        }
        // Immediately terminate active WebSockets belonging to the revoked device
        this.disconnectDeviceSockets(deviceId);
        return this.sendJson(res, 200, { revoked: true, device: revoked });
      }

      // -----------------------------------------------------------------------
      // Phase 3: Event-Driven Automations, Deadline Waits & Look-Around Suggestions
      // -----------------------------------------------------------------------

      // GET /api/automations
      if (method === 'GET' && pathname === '/api/automations') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const rawSpace = url.searchParams.get('spaceId');
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const automations = p3.automationEngine.listAutomations(auth.member, spaceId);
        return this.sendJson(res, 200, { automations });
      }

      // POST /api/automations
      if (method === 'POST' && pathname === '/api/automations') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const spaceFallback =
          (typeof body.spaceId === 'string' && body.spaceId) ||
          (req.headers['x-space-id'] as string | undefined) ||
          url.searchParams.get('spaceId') ||
          'family:shared';
        const automation = p3.automationEngine.createAutomation(auth.member, {
          ...body,
          spaceId: spaceFallback,
        } as AutomationCreateInput);
        return this.sendJson(res, 201, { automation });
      }

      // GET /api/automations/runs
      if (method === 'GET' && pathname === '/api/automations/runs') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const automationId = url.searchParams.get('automationId') ?? undefined;
        const runs = p3.automationEngine.listRuns(auth.member, automationId);
        return this.sendJson(res, 200, { runs });
      }

      // POST /api/automations/:id/trigger
      const autoTriggerMatch = /^\/api\/automations\/([a-z0-9_-]+)\/trigger$/.exec(pathname);
      if (method === 'POST' && autoTriggerMatch) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const run = await p3.automationEngine.triggerManual(auth.member, autoTriggerMatch[1]!);
        return this.sendJson(res, 200, { run });
      }

      // PATCH / DELETE /api/automations/:id
      const autoMatch = /^\/api\/automations\/([a-z0-9_-]+)$/.exec(pathname);
      if (autoMatch && method === 'PATCH') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const automation = p3.automationEngine.updateAutomation(
          auth.member,
          autoMatch[1]!,
          body as AutomationUpdateInput
        );
        return this.sendJson(res, 200, { automation });
      }
      if (autoMatch && method === 'DELETE') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const deleted = p3.automationEngine.deleteAutomation(auth.member, autoMatch[1]!);
        return this.sendJson(res, 200, { deleted });
      }

      // GET /api/suggestions
      if (method === 'GET' && pathname === '/api/suggestions') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const rawSpace = url.searchParams.get('spaceId');
        const rawStatus = url.searchParams.get('status');
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const status = rawStatus ? SuggestionStatusSchema.parse(rawStatus) : undefined;
        const suggestions = p3.lookAroundRunner.listSuggestions(auth.member, {
          spaceId,
          status,
        });
        return this.sendJson(res, 200, { suggestions });
      }

      // POST /api/suggestions/look-around
      if (method === 'POST' && pathname === '/api/suggestions/look-around') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const rawSpace =
          (typeof body.spaceId === 'string' && body.spaceId) ||
          url.searchParams.get('spaceId') ||
          undefined;
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const result = await p3.lookAroundRunner.runLookAround(auth.member, { spaceId });
        return this.sendJson(res, 200, result);
      }

      // POST /api/suggestions/:id/promote
      const suggestPromoteMatch = /^\/api\/suggestions\/([a-z0-9_-]+)\/promote$/.exec(pathname);
      if (method === 'POST' && suggestPromoteMatch) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const result = p3.lookAroundRunner.promoteSuggestion(
          auth.member,
          suggestPromoteMatch[1]!
        );
        return this.sendJson(res, 200, result);
      }

      // POST /api/suggestions/:id/dismiss
      const suggestDismissMatch = /^\/api\/suggestions\/([a-z0-9_-]+)\/dismiss$/.exec(pathname);
      if (method === 'POST' && suggestDismissMatch) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const suggestion = p3.lookAroundRunner.dismissSuggestion(
          auth.member,
          suggestDismissMatch[1]!
        );
        return this.sendJson(res, 200, { suggestion });
      }

      // -----------------------------------------------------------------------
      // Phase 3: Encrypted Space-Scoped File Vault & FTS5 Search
      // -----------------------------------------------------------------------

      // GET /api/vault/documents
      if (method === 'GET' && pathname === '/api/vault/documents') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const rawSpace = url.searchParams.get('spaceId');
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const q = url.searchParams.get('q') ?? undefined;
        const documents = p3.vault.listDocuments(auth.member, { spaceId, query: q });
        return this.sendJson(res, 200, { documents });
      }

      // POST /api/vault/documents
      if (method === 'POST' && pathname === '/api/vault/documents') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const contentBase64 =
          typeof body.contentBase64 === 'string' && body.contentBase64.length > 0
            ? body.contentBase64
            : typeof body.contentText === 'string'
              ? Buffer.from(body.contentText, 'utf8').toString('base64')
              : '';
        const parsed = VaultUploadInputSchema.parse({
          filename: body.filename,
          mimeType: body.mimeType ?? 'text/plain',
          spaceId:
            body.spaceId ??
            (req.headers['x-space-id'] as string | undefined) ??
            'family:shared',
          contentBase64,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          metadata:
            body.metadata && typeof body.metadata === 'object'
              ? (body.metadata as Record<string, unknown>)
              : undefined,
        });
        const content = Buffer.from(parsed.contentBase64, 'base64');
        const document = await p3.vault.uploadDocument(auth.member, {
          filename: parsed.filename,
          mimeType: parsed.mimeType,
          spaceId: parsed.spaceId,
          content,
          tags: parsed.tags,
          metadata: parsed.metadata,
        });
        return this.sendJson(res, 201, { document });
      }

      // GET /api/vault/documents/:id/download
      const vaultDownloadMatch = /^\/api\/vault\/documents\/([a-z0-9_-]+)\/download$/.exec(
        pathname
      );
      if (method === 'GET' && vaultDownloadMatch) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const { document, content } = p3.vault.downloadDocument(
          auth.member,
          vaultDownloadMatch[1]!
        );
        const safeName = document.filename.replace(/["\r\n]/g, '_');
        res.setHeader('Content-Type', document.mimeType || 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('Content-Length', String(content.byteLength));
        res.statusCode = 200;
        res.end(content);
        return;
      }

      // DELETE /api/vault/documents/:id
      const vaultDocMatch = /^\/api\/vault\/documents\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'DELETE' && vaultDocMatch) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const deleted = p3.vault.deleteDocument(auth.member, vaultDocMatch[1]!);
        return this.sendJson(res, 200, { deleted });
      }

      // -----------------------------------------------------------------------
      // Phase 3: Token-Isolated MCP & Connector Gateway
      // -----------------------------------------------------------------------

      // GET /api/connectors (Parents-only, masked config only)
      if (method === 'GET' && pathname === '/api/connectors') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const connectors = p3.connectorGateway.listMaskedConnectors(auth.member);
        return this.sendJson(res, 200, { connectors });
      }

      // PUT /api/connectors or PUT /api/connectors/:id (Parents-only)
      const connectorIdMatch = /^\/api\/connectors\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'PUT' && (pathname === '/api/connectors' || connectorIdMatch)) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const rawId = connectorIdMatch?.[1] ?? body.connectorId ?? body.id;
        const parsed = ConnectorConfigInputSchema.parse({
          ...body,
          connectorId: ConnectorIdSchema.parse(rawId),
        });
        const connector = p3.connectorGateway.saveConnectorConfig(auth.member, parsed);
        return this.sendJson(res, 200, { connector });
      }

      // DELETE /api/connectors or DELETE /api/connectors/:id (Parents-only)
      if (method === 'DELETE' && (pathname === '/api/connectors' || connectorIdMatch)) {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const rawId =
          connectorIdMatch?.[1] ??
          url.searchParams.get('id') ??
          body.connectorId ??
          body.id;
        const deleted = p3.connectorGateway.deleteConnectorConfig(
          auth.member,
          String(rawId ?? '')
        );
        return this.sendJson(res, 200, {
          deleted,
          connectors: p3.connectorGateway.listMaskedConnectors(auth.member),
        });
      }

      // POST /api/connectors/:id/invoke (Authenticated, bot.yaml ACL & Risk Tier gated)
      const connectorInvokeMatch = /^\/api\/connectors\/([a-z0-9_-]+)\/invoke$/.exec(pathname);
      if (method === 'POST' && connectorInvokeMatch) {
        const body = await this.readJsonBody(req);
        const { ctx, auth } = this.resolveAccessContextWithAuth(req, url, body);
        const p3 = this.requirePhase3();
        const toolName = String(body.toolName ?? body.tool ?? '').trim();
        if (!toolName) {
          return this.sendJson(res, 400, {
            error: 'Bad Request',
            message: 'Connector toolName is required.',
          });
        }
        const args =
          body.args && typeof body.args === 'object'
            ? (body.args as Record<string, unknown>)
            : {};
        const verifiedWithPin = this.resolveEffectivePinVerified(auth, body);
        const result = await p3.connectorGateway.invokeConnectorTool(
          ctx,
          connectorInvokeMatch[1]!,
          toolName,
          args,
          { verifiedWithPin }
        );
        const statusCode =
          result.outcome === 'denied' ? 403 : result.outcome === 'pending_approval' ? 202 : 200;
        return this.sendJson(res, statusCode, result);
      }

      // -----------------------------------------------------------------------
      // Phase 3: ACL-Propagating Inter-Bot Orchestration
      // -----------------------------------------------------------------------

      // GET /api/orchestration/messages
      if (method === 'GET' && pathname === '/api/orchestration/messages') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const rawSpace = url.searchParams.get('spaceId');
        const spaceId = rawSpace ? SpaceIdSchema.parse(rawSpace) : undefined;
        const messages = p3.orchestrator.listMessages(auth.member, spaceId);
        return this.sendJson(res, 200, { messages });
      }

      // POST /api/orchestration/messages
      if (method === 'POST' && pathname === '/api/orchestration/messages') {
        const auth = this.authenticateRequest(req, url);
        const p3 = this.requirePhase3();
        const body = await this.readJsonBody(req);
        const spaceId = SpaceIdSchema.parse(
          body.spaceId ??
            (req.headers['x-space-id'] as string | undefined) ??
            url.searchParams.get('spaceId') ??
            'family:shared'
        );
        const fromBotId = String(
          body.fromBotId ?? (req.headers['x-bot-id'] as string | undefined) ?? 'scheduler'
        );
        const toBotId = String(body.toBotId ?? '').trim();
        if (!toBotId) {
          return this.sendJson(res, 400, {
            error: 'Bad Request',
            message: 'toBotId is required for inter-bot orchestration.',
          });
        }
        const result = await p3.orchestrator.send({
          fromBotId,
          toBotId,
          // Always bind on_behalf_of to authenticated member (never trust spoofed body values)
          onBehalfOfMemberId: auth.member.id,
          spaceId,
          kind:
            body.kind === 'request' ||
            body.kind === 'reply' ||
            body.kind === 'notification'
              ? body.kind
              : 'handoff',
          subject: String(body.subject ?? `Handoff from ${fromBotId}`),
          body: String(body.body ?? body.intent ?? ''),
          itemId: typeof body.itemId === 'string' && body.itemId ? body.itemId : undefined,
          depth: typeof body.depth === 'number' ? body.depth : undefined,
        });
        return this.sendJson(res, 201, result);
      }

      // -----------------------------------------------------------------------
      // Phase 4: Host Profile Security (PIN Step-Up & Idle Auto-Lock)
      // -----------------------------------------------------------------------

      // GET /api/security/settings (Parents-only)
      if (method === 'GET' && pathname === '/api/security/settings') {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'security:settings:get');
        const p4 = this.requirePhase4();
        return this.sendJson(res, 200, { settings: p4.pinAuthManager.getSecuritySettings() });
      }

      // PUT /api/security/settings (Parents-only)
      if (method === 'PUT' && pathname === '/api/security/settings') {
        const auth = this.authenticateRequest(req, url);
        this.requireParent(auth, 'security:settings:update');
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const patch = HostSecuritySettingsSchema.partial().parse(body);
        const settings = p4.pinAuthManager.updateSecuritySettings(auth.member, patch);
        return this.sendJson(res, 200, { settings });
      }

      // GET /api/security/pins (Parents-only)
      if (method === 'GET' && pathname === '/api/security/pins') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const pins = p4.pinAuthManager.listPinStatuses(auth.member);
        return this.sendJson(res, 200, { pins });
      }

      // POST /api/security/pin (Parents set/reset any; members change their own)
      if (method === 'POST' && pathname === '/api/security/pin') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const newPin = PinSchema.parse(String(body.pin ?? body.newPin ?? ''));
        const currentPin =
          typeof body.currentPin === 'string' && body.currentPin ? body.currentPin : undefined;
        const targetMemberId = String(
          body.targetMemberId ??
            body.memberId ??
            auth.originalMember?.id ??
            auth.member.id
        ).trim();

        let actor = auth.member;
        if (auth.sessionLocked) {
          if (
            !currentPin ||
            !auth.originalMember ||
            targetMemberId !== auth.originalMember.id
          ) {
            throw new PinRequiredError(
              'Unlock your profile or provide your current PIN to update your PIN.'
            );
          }
          p4.pinAuthManager.verifyPin(auth.originalMember.id, currentPin, {
            now: p4.clock?.(),
          });
          actor = auth.originalMember;
        }

        const pinStatus = p4.pinAuthManager.setPin(actor, targetMemberId, newPin, {
          currentPin,
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, { pinStatus });
      }

      // POST /api/auth/unlock (Loopback profile unlock yielding short-lived host session)
      if (method === 'POST' && pathname === '/api/auth/unlock') {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          throw new UnauthorizedError('Host profile unlock is only allowed on loopback.');
        }
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const memberId = String(body.memberId ?? '').trim();
        if (!memberId) {
          return this.sendJson(res, 400, {
            error: 'Bad Request',
            message: 'memberId is required to unlock profile.',
          });
        }
        const pin = typeof body.pin === 'string' ? body.pin : undefined;
        const idleTimeoutMs =
          typeof body.idleTimeoutMs === 'number' &&
          Number.isFinite(body.idleTimeoutMs) &&
          body.idleTimeoutMs >= 50
            ? body.idleTimeoutMs
            : undefined;

        const unlocked = p4.pinAuthManager.unlockProfile(memberId, pin, {
          idleTimeoutMs,
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, {
          token: unlocked.token,
          session: unlocked.session,
          member: {
            ...unlocked.member,
            effectivePermittedSpaces: resolveMemberPermittedSpaces(unlocked.member),
            hasPin: p4.pinAuthManager.hasPin(unlocked.member.id),
          },
        });
      }

      // GET /api/auth/session
      if (method === 'GET' && pathname === '/api/auth/session') {
        const peek = url.searchParams.get('peek') === 'true';
        const auth = this.authenticateRequest(req, url, false, !peek);
        return this.sendJson(res, 200, {
          locked: Boolean(auth.sessionLocked),
          memberId: auth.member.id,
          originalMemberId: auth.originalMember?.id ?? auth.member.id,
          role: auth.member.role,
          effectiveClearance: resolveMemberPermittedSpaces(auth.member),
          hasFreshPin: Boolean(auth.hasFreshPin),
          session: auth.hostSession ?? null,
        });
      }

      // POST /api/auth/step-up (Fresh PIN confirmation for Tier 3 actions)
      if (method === 'POST' && pathname === '/api/auth/step-up') {
        const auth = this.authenticateRequest(req, url);
        if (auth.sessionLocked) {
          throw new PinRequiredError('Profile is locked. Unlock profile before Tier 3 step-up.');
        }
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const pin = String(body.pin ?? '');
        const result = p4.pinAuthManager.confirmStepUp(auth.member.id, pin, {
          sessionToken: auth.hostSessionToken ?? auth.kioskElevationToken,
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, result);
      }

      // POST /api/auth/lock (Manually drop back to family:shared clearance)
      if (method === 'POST' && pathname === '/api/auth/lock') {
        const p4 = this.requirePhase4();
        const rawToken = req.headers['x-host-session'] as string | undefined;
        const locked = rawToken
          ? p4.pinAuthManager.lockSession(rawToken, { now: p4.clock?.() })
          : true;
        this.broadcast({
          type: 'security.locked',
          spaceId: 'family:shared',
          payload: { reason: 'manual_lock' },
        });
        return this.sendJson(res, 200, {
          locked,
          effectiveClearance: ['family:shared'],
        });
      }

      // -----------------------------------------------------------------------
      // Phase 4: Kid/Teen Supervision Limits & Parents-Only Weekly Study Summary
      // -----------------------------------------------------------------------

      // GET /api/supervision/limits (Parents-only)
      if (method === 'GET' && pathname === '/api/supervision/limits') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const limits = p4.supervisionManager.listLimits(auth.member);
        return this.sendJson(res, 200, { limits });
      }

      // GET /api/supervision/my-limits (Authenticated member's own current status)
      if (method === 'GET' && pathname === '/api/supervision/my-limits') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const status = p4.supervisionManager.getMemberLimitStatus(
          auth.member,
          p4.clock?.()
        );
        return this.sendJson(res, 200, status);
      }

      // PUT /api/supervision/limits/:memberId (Parents-only)
      const limitMemberMatch = /^\/api\/supervision\/limits\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'PUT' && limitMemberMatch) {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const patch = ChildLimitsUpdateInputSchema.parse(body);
        const limits = p4.supervisionManager.updateLimits(
          auth.member,
          limitMemberMatch[1]!,
          patch
        );
        return this.sendJson(res, 200, { limits });
      }

      // GET /api/study/summary (Parents-only weekly study summary)
      if (method === 'GET' && pathname === '/api/study/summary') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const memberId = url.searchParams.get('memberId') ?? undefined;
        const rawDays = url.searchParams.get('days');
        const days = rawDays ? Number.parseInt(rawDays, 10) : undefined;
        const summary = p4.supervisionManager.getWeeklyStudySummary(auth.member, {
          memberId,
          days: days && Number.isFinite(days) ? days : undefined,
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, summary);
      }

      // -----------------------------------------------------------------------
      // Phase 4: Kitchen Kiosk Dashboard, Shared Chores & Time-Limited Elevation
      // -----------------------------------------------------------------------

      // GET /api/kiosk/dashboard (Strictly family:shared, no-store cache headers)
      if (method === 'GET' && pathname === '/api/kiosk/dashboard') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        const dashboard = await p4.kioskManager.getDashboard(auth.member, {
          elevationToken: auth.kioskElevationToken,
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, dashboard);
      }

      // GET /api/chores
      if (method === 'GET' && pathname === '/api/chores') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const assignedMemberId = url.searchParams.get('memberId') ?? undefined;
        const chores = p4.kioskManager.listChores(auth.member, { assignedMemberId });
        return this.sendJson(res, 200, { spaceId: 'family:shared', chores });
      }

      // POST /api/chores
      if (method === 'POST' && pathname === '/api/chores') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const chore = p4.kioskManager.createChore(auth.member, {
          title: String(body.title ?? ''),
          assignedMemberId: String(body.assignedMemberId ?? ''),
          dueDate: typeof body.dueDate === 'string' ? body.dueDate : null,
          points: typeof body.points === 'number' ? body.points : 1,
        });
        return this.sendJson(res, 201, { chore });
      }

      // POST /api/kiosk/chores/:id/toggle OR /api/chores/:id/toggle
      const choreToggleMatch = /^\/api\/(?:kiosk\/)?chores\/([a-z0-9_-]+)\/toggle$/.exec(
        pathname
      );
      if (method === 'POST' && choreToggleMatch) {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const chore = p4.kioskManager.toggleChore(auth.member, choreToggleMatch[1]!, {
          avatarMemberId:
            typeof body.avatarMemberId === 'string' ? body.avatarMemberId : undefined,
          completed: typeof body.completed === 'boolean' ? body.completed : undefined,
        });
        return this.sendJson(res, 200, { chore });
      }

      // POST /api/kiosk/elevate
      if (method === 'POST' && pathname === '/api/kiosk/elevate') {
        const auth = this.authenticateRequest(req, url);
        if (
          auth.authMode === 'bearer' &&
          auth.member.role !== 'kiosk' &&
          auth.member.role !== 'parent'
        ) {
          throw new AccessDeniedError(
            'Kiosk parent elevation is only permitted on kiosk or host sessions.',
            { actorMemberId: auth.member.id }
          );
        }
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const parentMemberId = String(body.parentMemberId ?? body.memberId ?? '').trim();
        const pin = String(body.pin ?? '');
        if (!parentMemberId) {
          return this.sendJson(res, 400, {
            error: 'Bad Request',
            message: 'parentMemberId is required.',
          });
        }
        const durationMs =
          typeof body.durationMs === 'number' && Number.isFinite(body.durationMs)
            ? body.durationMs
            : undefined;
        const result = p4.kioskManager.elevateWithParentPin(parentMemberId, pin, {
          durationMs,
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, result);
      }

      // GET /api/kiosk/elevation
      if (method === 'GET' && pathname === '/api/kiosk/elevation') {
        const p4 = this.requirePhase4();
        const token = req.headers['x-kiosk-elevation'] as string | undefined;
        if (!token) {
          return this.sendJson(res, 200, {
            elevation: {
              active: false,
              sessionId: null,
              parentMemberId: null,
              parentDisplayName: null,
              elevatedAt: null,
              expiresAt: null,
              remainingMs: 0,
              clearance: ['family:shared'],
            },
          });
        }
        const resolved = p4.kioskManager.resolveElevation(token, { now: p4.clock?.() });
        return this.sendJson(res, 200, { elevation: resolved.elevation });
      }

      // POST /api/kiosk/elevation/end
      if (method === 'POST' && pathname === '/api/kiosk/elevation/end') {
        const p4 = this.requirePhase4();
        const token = req.headers['x-kiosk-elevation'] as string | undefined;
        const ended = token
          ? p4.kioskManager.endElevation(token, { now: p4.clock?.() })
          : false;
        return this.sendJson(res, 200, { ended, clearance: ['family:shared'] });
      }

      // -----------------------------------------------------------------------
      // Phase 4: Parents-Only Encrypted Backup & Restore
      // -----------------------------------------------------------------------

      // GET /api/backup/status
      if (method === 'GET' && pathname === '/api/backup/status') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const status = p4.backupManager.getStatus(auth.member);
        return this.sendJson(res, 200, status);
      }

      // PUT /api/backup/config
      if (method === 'PUT' && pathname === '/api/backup/config') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const config = p4.backupManager.updateConfig(auth.member, {
          targetDir: typeof body.targetDir === 'string' ? body.targetDir : undefined,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : undefined,
          retentionCount:
            typeof body.retentionCount === 'number' ? body.retentionCount : undefined,
          passphrase: typeof body.passphrase === 'string' ? body.passphrase : undefined,
        });
        return this.sendJson(res, 200, { config });
      }

      // POST /api/backup/run
      if (method === 'POST' && pathname === '/api/backup/run') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const result = await p4.backupManager.createBackup(auth.member, {
          passphrase: typeof body.passphrase === 'string' ? body.passphrase : undefined,
          targetDir: typeof body.targetDir === 'string' ? body.targetDir : undefined,
          retentionCount:
            typeof body.retentionCount === 'number' ? body.retentionCount : undefined,
          trigger: 'manual',
          now: p4.clock?.(),
        });
        return this.sendJson(res, 201, result);
      }

      // POST /api/backup/verify
      if (method === 'POST' && pathname === '/api/backup/verify') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const result = p4.backupManager.verifyArchive(
          auth.member,
          String(body.archivePath ?? ''),
          String(body.passphrase ?? '')
        );
        return this.sendJson(res, 200, result);
      }

      // POST /api/backup/restore
      if (method === 'POST' && pathname === '/api/backup/restore') {
        const auth = this.authenticateRequest(req, url);
        const p4 = this.requirePhase4();
        const body = await this.readJsonBody(req);
        const result = await p4.backupManager.restoreBackup(auth.member, {
          archivePath: String(body.archivePath ?? ''),
          passphrase: String(body.passphrase ?? ''),
          now: p4.clock?.(),
        });
        return this.sendJson(res, 200, result);
      }

      this.sendJson(res, 404, { error: 'Not Found', path: pathname });
    } catch (error) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (error instanceof PinLockedError) {
        this.sendJson(res, 429, {
          error: 'PinLocked',
          message: error.message,
          lockedUntil: error.lockedUntil,
          retryAfterMs: error.retryAfterMs,
        });
        return;
      }
      if (error instanceof PinRequiredError || error instanceof UnauthorizedError) {
        this.sendJson(res, 401, { error: 'Unauthorized', message: error.message });
        return;
      }
      if (error instanceof PrivacyBlockedError) {
        this.sendJson(res, 403, {
          error: 'PrivacyBlocked',
          message: error.message,
          botId: error.botId,
          attemptedProvider: error.attemptedProvider,
        });
        return;
      }
      if (error instanceof SupervisionLimitError) {
        this.sendJson(res, 403, {
          error: 'SupervisionLimit',
          limitKind: error.limitKind,
          message: error.message,
        });
        return;
      }
      if (error instanceof AccessDeniedError) {
        this.sendJson(res, 403, { error: 'Forbidden', message: error.message });
        return;
      }
      if (error instanceof NotFoundError) {
        this.sendJson(res, 404, { error: 'Not Found', message: error.message });
        return;
      }
      if (error instanceof BackupIntegrityError) {
        this.sendJson(res, 400, { error: 'BackupIntegrityError', message: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      this.sendJson(res, 400, { error: 'Bad Request', message });
    }
  }

  private requirePhase3() {
    if (!this.phase3) {
      throw new Error('Phase 3 services are not initialized on HubServer.');
    }
    return this.phase3;
  }

  private requirePhase4() {
    if (!this.phase4) {
      throw new Error('Phase 4 services are not initialized on HubServer.');
    }
    return this.phase4;
  }

  private resolveAccessContextWithAuth(
    req: http.IncomingMessage,
    url: URL,
    body?: Record<string, unknown>
  ): { ctx: AccessContext; auth: AuthenticatedRequest } {
    const auth = this.authenticateRequest(req, url);
    const botId =
      (req.headers['x-bot-id'] as string | undefined) ??
      url.searchParams.get('botId') ??
      (typeof body?.botId === 'string' ? body.botId : undefined) ??
      'scheduler';
    const rawSpaceId =
      (req.headers['x-space-id'] as string | undefined) ??
      url.searchParams.get('spaceId') ??
      (typeof body?.spaceId === 'string' ? body.spaceId : undefined) ??
      'family:shared';

    const activeSpace = SpaceIdSchema.parse(rawSpaceId);
    const bot: BotManifest = this.botLoader.loadBot(botId).manifest;

    return { ctx: { member: auth.member, bot, activeSpace }, auth };
  }

  private resolveAccessContext(
    req: http.IncomingMessage,
    url: URL,
    body?: Record<string, unknown>
  ): AccessContext {
    return this.resolveAccessContextWithAuth(req, url, body).ctx;
  }

  private serveStaticPwa(pathname: string, res: http.ServerResponse): void {
    const staticRoot = this.staticDir;
    if (!staticRoot || !fs.existsSync(staticRoot)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.statusCode = 200;
      res.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Family OS Mobile Hub</title></head><body style="background:#020617;color:#e2e8f0;font-family:system-ui,sans-serif;padding:2rem"><h1>Family OS Hub</h1><p>Hub API is live. Run <code>corepack pnpm build</code> to build the Mobile PWA bundle.</p></body></html>`
      );
      return;
    }

    const safeRel = path
      .normalize(pathname === '/' || pathname === '/mobile' || pathname.startsWith('/mobile/')
        ? '/index.html'
        : pathname)
      .replace(/^(\.\.[/\\])+/, '')
      .replace(/^[/\\]+/, '');

    let filePath = path.join(staticRoot, safeRel);
    const resolvedRoot = path.resolve(staticRoot);
    const resolvedTarget = path.resolve(filePath);

    if (!resolvedTarget.startsWith(resolvedRoot)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(resolvedTarget) || fs.statSync(resolvedTarget).isDirectory()) {
      // SPA fallback for client-side routes like /mobile
      filePath = path.join(resolvedRoot, 'index.html');
    } else {
      filePath = resolvedTarget;
    }

    if (!fs.existsSync(filePath)) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
    if (ext === '.html' || path.basename(filePath) === 'sw.js') {
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.statusCode = 200;
    fs.createReadStream(filePath).pipe(res);
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  }

  private sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
    res.statusCode = statusCode;
    res.end(JSON.stringify(data));
  }
}
