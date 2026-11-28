import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  SpaceIdSchema,
  canMemberAccessBot,
  resolveMemberPermittedSpaces,
  type AccessContext,
  type BotManifest,
  type FamilyMember,
  type SpaceId,
} from '@family-orca/shared';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';

export interface HubServerOptions {
  host?: string;
  port?: number;
  dataDir: string;
}

export interface HubEvent {
  type: 'hub:ready' | 'item:created' | 'item:updated' | 'message:created' | 'memory:created';
  spaceId?: SpaceId;
  payload: Record<string, unknown>;
  timestamp: string;
}

export class HubServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly dataDir: string;
  private readonly startedAt = Date.now();
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;

  constructor(
    private readonly repository: PolicyRepository,
    private readonly botLoader: BotWorkspaceLoader,
    options: HubServerOptions
  ) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 4848;
    this.dataDir = options.dataDir;
  }

  get address(): { host: string; port: number; url: string; wsUrl: string } {
    const port = this.boundPort || this.requestedPort;
    return {
      host: this.host,
      port,
      url: `http://${this.host}:${port}`,
      wsUrl: `ws://${this.host}:${port}/ws`,
    };
  }

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string }> {
    if (this.httpServer) {
      return this.address;
    }

    this.httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });
    this.wss.on('connection', (socket) => {
      const readyEvent: HubEvent = {
        type: 'hub:ready',
        payload: { host: this.host, port: this.boundPort },
        timestamp: new Date().toISOString(),
      };
      socket.send(JSON.stringify(readyEvent));
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(this.requestedPort, this.host, () => {
        const addr = this.httpServer!.address() as AddressInfo;
        this.boundPort = addr.port;
        resolve();
      });
    });

    return this.address;
  }

  async stop(): Promise<void> {
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.close();
      }
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
  }

  broadcast(event: Omit<HubEvent, 'timestamp'>): void {
    if (!this.wss) return;
    const message = JSON.stringify({
      ...event,
      timestamp: new Date().toISOString(),
    });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, x-member-id, x-bot-id, x-space-id'
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    try {
      const url = new URL(req.url ?? '/', `http://${this.host}:${this.boundPort || 80}`);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      // GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        return this.sendJson(res, 200, {
          status: 'ok',
          service: 'family-orca-hub',
          version: '0.1.0',
          uptimeMs: Date.now() - this.startedAt,
          host: this.host,
          port: this.boundPort,
          bindMode: this.host === '127.0.0.1' ? 'local-only' : 'lan',
          dataDir: this.dataDir,
        });
      }

      // GET /api/profiles
      if (method === 'GET' && pathname === '/api/profiles') {
        const members = this.repository.listMembers().map((m) => ({
          ...m,
          effectivePermittedSpaces: resolveMemberPermittedSpaces(m),
        }));
        const spaces = this.repository.listSpaces();
        return this.sendJson(res, 200, { members, spaces });
      }

      // GET /api/bots
      if (method === 'GET' && pathname === '/api/bots') {
        const member = this.resolveMember(req, url);
        const bots = this.botLoader.loadAllBots();

        const payload = bots
          .map((ws) => {
            const access = canMemberAccessBot(member, ws.manifest);
            return {
              manifest: ws.manifest,
              accessible: access.allowed,
              effectiveSpaces: access.effectiveSpaces,
              reason: access.reason,
            };
          })
          .filter((entry) => url.searchParams.get('includeRestricted') === 'true' || entry.accessible);

        return this.sendJson(res, 200, { memberId: member.id, bots: payload });
      }

      // GET /api/bots/:botId
      const botMatch = /^\/api\/bots\/([a-z0-9_-]+)$/.exec(pathname);
      if (method === 'GET' && botMatch) {
        const member = this.resolveMember(req, url);
        const workspace = this.botLoader.loadBot(botMatch[1]!);
        const access = canMemberAccessBot(member, workspace.manifest);
        if (!access.allowed) {
          throw new AccessDeniedError(access.reason, {
            actorMemberId: member.id,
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
        const member = this.resolveMember(req, url);
        if (member.role !== 'parent') {
          throw new AccessDeniedError('Editing bot MEMORY.md requires a parent profile.', {
            actorMemberId: member.id,
            botId: botMemMatch[1]!,
          });
        }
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
        const item = this.repository.createItem(ctx, {
          title: String(body.title ?? 'Untitled item'),
          summary: typeof body.summary === 'string' ? body.summary : '',
          priority: (body.priority as 'low' | 'normal' | 'high' | 'urgent') ?? 'normal',
          needsYou: (body.needsYou as never) ?? null,
        });
        this.broadcast({ type: 'item:created', spaceId: item.spaceId, payload: { item } });
        return this.sendJson(res, 201, { item });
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
        this.broadcast({ type: 'item:updated', spaceId: item.spaceId, payload: { item } });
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
        const entry = this.repository.addMemoryEntry(ctx, {
          title: String(body.title ?? 'Note'),
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        });
        this.broadcast({ type: 'memory:created', spaceId: entry.spaceId, payload: { entry } });
        return this.sendJson(res, 201, { entry });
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
        this.broadcast({ type: 'message:created', spaceId: message.spaceId, payload: { message } });
        return this.sendJson(res, 201, { message });
      }

      // POST /api/chat (user message + space-aware bot reply)
      if (method === 'POST' && pathname === '/api/chat') {
        const ctx = this.resolveAccessContext(req, url);
        const body = await this.readJsonBody(req);
        const content = String(body.content ?? '');
        const userMessage = this.repository.addMessage(ctx, {
          senderType: 'member',
          senderId: ctx.member.id,
          content,
        });
        const memories = this.repository.listMemoryEntries(ctx, false).slice(0, 2);
        const memoryHint =
          memories.length > 0
            ? ` Grounded in ${memories.length} memory note(s) scoped strictly to [${ctx.activeSpace}].`
            : ` Scoped strictly to [${ctx.activeSpace}].`;

        let replyText: string;
        if (ctx.bot.id === 'tutor') {
          replyText = `Great question, ${ctx.member.displayName}! Let's work through it step by step (Socratic mode — hints only): what is the very first clue or known quantity in "${content.slice(0, 80)}"?${memoryHint}`;
        } else if (ctx.bot.id === 'household-cfo') {
          replyText = `[Parents-Only · ${ctx.activeSpace}] Noted for ${ctx.member.displayName}: "${content.slice(0, 80)}". Any payment or transfer will create a Tier 2/3 Needs You approval card before money moves.${memoryHint}`;
        } else if (ctx.bot.id === 'home-ops') {
          replyText = `[Home Ops · ${ctx.activeSpace}] Comfort controls (lights & thermostat) are Tier 1 reversible; exterior locks remain Tier 3 parents-only. Ready to help with "${content.slice(0, 80)}".${memoryHint}`;
        } else {
          replyText = `[${ctx.bot.name} · ${ctx.activeSpace}] Got it, ${ctx.member.displayName}! I logged your request ("${content.slice(0, 80)}") under space "${ctx.activeSpace}".${memoryHint}`;
        }

        const botReply = this.repository.addMessage(ctx, {
          senderType: 'bot',
          senderId: ctx.bot.id,
          content: replyText,
        });
        this.broadcast({
          type: 'message:created',
          spaceId: ctx.activeSpace,
          payload: { userMessage, botReply },
        });
        return this.sendJson(res, 201, { userMessage, botReply });
      }

      // GET /api/audit
      if (method === 'GET' && pathname === '/api/audit') {
        const member = this.resolveMember(req, url);
        const entries = this.repository.listAuditLogs(member);
        return this.sendJson(res, 200, { entries });
      }

      this.sendJson(res, 404, { error: 'Not Found', path: pathname });
    } catch (error) {
      if (error instanceof AccessDeniedError) {
        this.sendJson(res, 403, { error: 'Forbidden', message: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      this.sendJson(res, 400, { error: 'Bad Request', message });
    }
  }

  private resolveMember(req: http.IncomingMessage, url: URL): FamilyMember {
    const memberId =
      (req.headers['x-member-id'] as string | undefined) ??
      url.searchParams.get('memberId') ??
      'mom';
    const member = this.repository.getMember(memberId);
    if (!member) {
      throw new Error(`Unknown member "${memberId}".`);
    }
    return member;
  }

  private resolveAccessContext(req: http.IncomingMessage, url: URL): AccessContext {
    const member = this.resolveMember(req, url);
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

    return { member, bot, activeSpace };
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
