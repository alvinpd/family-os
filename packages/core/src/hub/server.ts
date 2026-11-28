import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ConfigurableProviderNameSchema,
  PairingInviteCreateInputSchema,
  SpaceIdSchema,
  canMemberAccessBot,
  resolveMemberPermittedSpaces,
  type AccessContext,
  type BotManifest,
  type FamilyMember,
  type NetworkSettings,
  type PairedDevice,
  type RealtimeEvent,
  type SpaceId,
} from '@family-os/shared';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import type { BotRunner, BotRunnerEventSink } from '../bots/bot-runner.js';
import { PrivacyBlockedError } from '../llm/llm-router.js';
import {
  PairingManager,
  UnauthorizedError,
  detectLanIpv4,
} from '../pairing/pairing-manager.js';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SecretStore } from '../secrets/secret-store.js';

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
    type: 'chat.message' | 'item.updated' | 'item.needs_you' | 'memory.changed';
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
    allowQueryToken = false
  ): AuthenticatedRequest {
    const headerToken = extractBearerToken(req);
    const queryToken = allowQueryToken ? url.searchParams.get('token') : null;
    const token = headerToken ?? queryToken;

    if (token) {
      const verified = this.pairingManager.authenticateBearerToken(token);
      if (!verified) {
        throw new UnauthorizedError('Invalid or revoked device bearer token.');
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

    const memberId =
      (req.headers['x-member-id'] as string | undefined) ??
      url.searchParams.get('memberId') ??
      'mom';
    const member = this.repository.getMember(memberId);
    if (!member) {
      throw new Error(`Unknown member "${memberId}".`);
    }

    return {
      member,
      authMode: 'loopback',
    };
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
      'Content-Type, Authorization, x-member-id, x-bot-id, x-space-id'
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');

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
        const auth = this.authenticateRequest(req, url);
        const allSpaces = this.repository.listSpaces();

        if (auth.authMode === 'bearer') {
          // Paired mobile devices see only their bound profile & permitted spaces
          const permitted = resolveMemberPermittedSpaces(auth.member);
          const permittedSet = new Set(permitted);
          return this.sendJson(res, 200, {
            authMode: 'bearer',
            authenticatedMemberId: auth.member.id,
            device: auth.device ?? null,
            members: [
              {
                ...auth.member,
                effectivePermittedSpaces: permitted,
              },
            ],
            spaces: allSpaces.filter((s) => permittedSet.has(s.id)),
          });
        }

        const members = this.repository.listMembers().map((m) => ({
          ...m,
          effectivePermittedSpaces: resolveMemberPermittedSpaces(m),
        }));
        return this.sendJson(res, 200, {
          authMode: 'loopback',
          authenticatedMemberId: auth.member.id,
          device: null,
          members,
          spaces: allSpaces,
        });
      }

      // GET /api/bots
      if (method === 'GET' && pathname === '/api/bots') {
        const auth = this.authenticateRequest(req, url);
        const bots = this.botLoader.loadAllBots();

        const payload = bots
          .map((ws) => {
            const access = canMemberAccessBot(auth.member, ws.manifest);
            return {
              manifest: ws.manifest,
              accessible: access.allowed,
              effectiveSpaces: access.effectiveSpaces,
              reason: access.reason,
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
        return this.sendJson(res, 201, { item, auditId: auditEntry.id });
      }

      // POST /api/items/:itemId/approve
      const approveMatch = /^\/api\/items\/([a-z0-9_-]+)\/approve$/.exec(pathname);
      if (method === 'POST' && approveMatch) {
        const ctx = this.resolveAccessContext(req, url);
        const body = await this.readJsonBody(req);
        const item = this.repository.resolveNeedsYouAsk(
          ctx,
          approveMatch[1]!,
          String(body.optionId ?? ''),
          { verifiedWithPin: Boolean(body.verifiedWithPin) }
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

      this.sendJson(res, 404, { error: 'Not Found', path: pathname });
    } catch (error) {
      if (error instanceof UnauthorizedError) {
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
      if (error instanceof AccessDeniedError) {
        this.sendJson(res, 403, { error: 'Forbidden', message: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      this.sendJson(res, 400, { error: 'Bad Request', message });
    }
  }

  private resolveAccessContext(req: http.IncomingMessage, url: URL): AccessContext {
    const auth = this.authenticateRequest(req, url);
    const botId =
      (req.headers['x-bot-id'] as string | undefined) ??
      url.searchParams.get('botId') ??
      'scheduler';
    const rawSpaceId =
      (req.headers['x-space-id'] as string | undefined) ??
      url.searchParams.get('spaceId') ??
      'family:shared';

    const activeSpace = SpaceIdSchema.parse(rawSpaceId);
    const bot: BotManifest = this.botLoader.loadBot(botId).manifest;

    return { member: auth.member, bot, activeSpace };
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
