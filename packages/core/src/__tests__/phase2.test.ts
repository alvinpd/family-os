import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { BotManifest, RealtimeEvent } from '@family-os/shared';
import {
  BotRunner,
  BotWorkspaceLoader,
  FamilyOsHub,
  HouseholdDatabase,
  LlmRouter,
  PolicyRepository,
  PrivacyBlockedError,
  SecretStore,
  encodeQrMatrix,
  generateQrSvg,
} from '../index.js';

const TEMPLATES_DIR = path.resolve(__dirname, '../../../../templates/bots');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function openWsAndCollect(url: string): Promise<{
  ws: WebSocket;
  events: RealtimeEvent[];
  waitForEvent: (predicate: (e: RealtimeEvent) => boolean, timeoutMs?: number) => Promise<RealtimeEvent>;
  waitForClose: (timeoutMs?: number) => Promise<number>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events: RealtimeEvent[] = [];
    const listeners: Array<() => void> = [];
    let closedCode: number | null = null;
    const closeListeners: Array<(code: number) => void> = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as RealtimeEvent;
      events.push(parsed);
      for (const fn of [...listeners]) fn();
    });

    ws.on('close', (code) => {
      closedCode = code;
      for (const fn of closeListeners) fn(code);
    });

    ws.once('error', reject);
    ws.once('open', () => {
      const waitForEvent = (
        predicate: (e: RealtimeEvent) => boolean,
        timeoutMs = 3000
      ): Promise<RealtimeEvent> => {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);

        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = listeners.indexOf(check);
            if (idx >= 0) listeners.splice(idx, 1);
            rej(new Error('Timed out waiting for WebSocket event'));
          }, timeoutMs);

          const check = () => {
            const found = events.find(predicate);
            if (found) {
              clearTimeout(timer);
              const idx = listeners.indexOf(check);
              if (idx >= 0) listeners.splice(idx, 1);
              res(found);
            }
          };
          listeners.push(check);
        });
      };

      const waitForClose = (timeoutMs = 3000): Promise<number> => {
        if (closedCode !== null) return Promise.resolve(closedCode);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timed out waiting for WS close')), timeoutMs);
          closeListeners.push((code) => {
            clearTimeout(timer);
            res(code);
          });
        });
      };

      resolve({ ws, events, waitForEvent, waitForClose });
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('Phase 2 — LlmRouter, Privacy Enforcement & Multi-Provider Parsing', () => {
  const baseBot: BotManifest = {
    id: 'household-cfo',
    name: 'Household CFO',
    emoji: '💼',
    description: 'Finances',
    max_clearance: ['family:parents'],
    allowed_members: ['parent'],
    connectors: [],
    handoffs: { can_message: [], max_depth: 2 },
    model_route: {
      primary: 'claude-sonnet-4',
      fallback: 'ollama/llama3.3',
      local_only: false,
    },
    guardrails: { default_risk_tier: 2, rules: [] },
  };

  it('enforces local_only privacy policy: refuses cloud providers and routes to Ollama when configured', async () => {
    const tmp = createTempDir('family-os-llm-privacy-');
    const store = new SecretStore({ dataDir: tmp, masterKey: 'test-master-key-01' });

    // Configure cloud Anthropic key ONLY (Ollama NOT configured)
    store.setProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-secret-cloud-key-9999',
      enabled: true,
    });

    const mockFetch = vi.fn();
    const router = new LlmRouter(store, { fetchImpl: mockFetch as unknown as typeof fetch });

    const localOnlyBot: BotManifest = {
      ...baseBot,
      model_route: {
        primary: 'claude-sonnet-4',
        fallback: 'ollama/llama3.3',
        local_only: true,
      },
    };

    // Must throw PrivacyBlockedError and NEVER invoke fetch for cloud Anthropic
    await expect(
      router.complete({
        bot: localOnlyBot,
        memberId: 'mom',
        spaceId: 'family:parents',
        systemPrompt: 'Confidential tax data',
        messages: [{ role: 'user', content: 'Summarize savings' }],
      })
    ).rejects.toThrow(PrivacyBlockedError);
    expect(mockFetch).not.toHaveBeenCalled();

    // Now configure Ollama local provider -> local_only bot skips cloud primary and routes to Ollama!
    store.setProviderConfig({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'llama3.3',
      enabled: true,
    });

    mockFetch.mockResolvedValueOnce(
      makeJsonResponse({
        model: 'llama3.3',
        message: { content: 'Local Ollama summary complete.', tool_calls: [] },
        prompt_eval_count: 42,
        eval_count: 18,
      })
    );

    const res = await router.complete({
      bot: localOnlyBot,
      memberId: 'mom',
      spaceId: 'family:parents',
      systemPrompt: 'Confidential tax data',
      messages: [{ role: 'user', content: 'Summarize savings' }],
    });

    expect(res.provider).toBe('ollama');
    expect(res.model).toBe('llama3.3');
    expect(res.text).toBe('Local Ollama summary complete.');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('http://127.0.0.1:11434/api/chat');
  });

  it('parses text, structured JSON tool calls, and token usage for Anthropic, OpenAI, Gemini, and Ollama', async () => {
    const tmp = createTempDir('family-os-llm-providers-');
    const db = new HouseholdDatabase(path.join(tmp, 'household.db'));
    const repo = new PolicyRepository(db);
    repo.seedDefaults();
    const store = new SecretStore({ dataDir: tmp, masterKey: 'test-master-key-02' });

    store.setProviderConfig({ provider: 'anthropic', apiKey: 'sk-ant-1234567890', enabled: true });
    store.setProviderConfig({ provider: 'openai', apiKey: 'sk-openai-1234567890', enabled: true });
    store.setProviderConfig({ provider: 'gemini', apiKey: 'AIzaSyTestKey123456', enabled: true });
    store.setProviderConfig({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'llama3.3',
      enabled: true,
    });

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('api.anthropic.com/v1/messages')) {
        return makeJsonResponse({
          model: 'claude-sonnet-4-20250514',
          content: [
            { type: 'text', text: 'Anthropic response' },
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'remember_fact',
              input: { title: 'Vet Date', content: 'Next Tuesday 3 PM' },
            },
          ],
          usage: { input_tokens: 100, output_tokens: 30 },
        });
      }
      if (url.includes('api.openai.com/v1/chat/completions')) {
        return makeJsonResponse({
          model: 'gpt-4o-mini',
          choices: [
            {
              message: {
                content: 'OpenAI response',
                tool_calls: [
                  {
                    id: 'call_1',
                    function: {
                      name: 'create_item',
                      arguments: JSON.stringify({ title: 'Buy milk', priority: 'normal' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 25, total_tokens: 105 },
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Gemini response' },
                  {
                    functionCall: {
                      name: 'search_memory',
                      args: { query: 'allergy' },
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 60,
            candidatesTokenCount: 20,
            totalTokenCount: 80,
          },
        });
      }
      if (url.includes('127.0.0.1:11434/api/chat')) {
        return makeJsonResponse({
          model: 'llama3.3',
          message: {
            content: 'Ollama response',
            tool_calls: [
              {
                function: {
                  name: 'request_approval',
                  arguments: { title: 'Pay Water Bill', question: 'Pay $64?', riskTier: 2 },
                },
              },
            ],
          },
          prompt_eval_count: 50,
          eval_count: 15,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const router = new LlmRouter(store, {
      fetchImpl: mockFetch as unknown as typeof fetch,
      repository: repo,
    });

    const anthro = await router.complete({
      bot: { ...baseBot, model_route: { primary: 'claude-sonnet-4', local_only: false } },
      memberId: 'mom',
      spaceId: 'family:parents',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(anthro.provider).toBe('anthropic');
    expect(anthro.toolCalls[0]?.name).toBe('remember_fact');
    expect(anthro.usage.totalTokens).toBe(130);

    const oai = await router.complete({
      bot: { ...baseBot, model_route: { primary: 'openai/gpt-4o-mini', local_only: false } },
      memberId: 'mom',
      spaceId: 'family:parents',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(oai.provider).toBe('openai');
    expect(oai.toolCalls[0]?.name).toBe('create_item');
    expect(oai.toolCalls[0]?.arguments.title).toBe('Buy milk');

    const gem = await router.complete({
      bot: { ...baseBot, model_route: { primary: 'gemini-2.5-flash', local_only: false } },
      memberId: 'mom',
      spaceId: 'family:parents',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(gem.provider).toBe('gemini');
    expect(gem.toolCalls[0]?.name).toBe('search_memory');
    expect(gem.usage.totalTokens).toBe(80);

    const oll = await router.complete({
      bot: { ...baseBot, model_route: { primary: 'ollama/llama3.3', local_only: true } },
      memberId: 'mom',
      spaceId: 'family:parents',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(oll.provider).toBe('ollama');
    expect(oll.toolCalls[0]?.name).toBe('request_approval');

    // Verify usage_log aggregation
    const mom = repo.getMember('mom')!;
    const summary = repo.getUsageSummary(mom);
    expect(summary.totalRequests).toBe(4);
    expect(summary.totalTokens).toBe(130 + 105 + 80 + 65);
    expect(summary.bots[0]?.botId).toBe('household-cfo');

    db.close();
  });
});

describe('Phase 2 — BotRunner ACL-Scoped Memory, Tier 1 Undo & Tier 2 Needs You Cards', () => {
  it('injects only space-scoped memories, executes Tier 1 reversible writes + 1-tap undo, and pauses Tier 2 into Needs You', async () => {
    const tmp = createTempDir('family-os-botrunner-');
    const capturedSystemPrompts: string[] = [];

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        system?: string;
        messages?: Array<{ role: string; content: string }>;
      };
      if (payload.system) capturedSystemPrompts.push(payload.system);
      const lastUser = [...(payload.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';

      if (lastUser.includes('save soccer note')) {
        return makeJsonResponse({
          model: 'claude-sonnet-4-20250514',
          content: [
            { type: 'text', text: 'I saved that soccer note for the family.' },
            {
              type: 'tool_use',
              id: 'tu_mem_1',
              name: 'remember_fact',
              input: {
                title: 'Saturday Cleats',
                content: 'Bring extra water bottles and blue jersey.',
                tags: ['soccer'],
              },
            },
          ],
          usage: { input_tokens: 90, output_tokens: 40 },
        });
      }

      if (lastUser.includes('order groceries')) {
        return makeJsonResponse({
          model: 'claude-sonnet-4-20250514',
          content: [
            { type: 'text', text: 'I prepared the grocery order for parent sign-off.' },
            {
              type: 'tool_use',
              id: 'tu_apr_1',
              name: 'request_approval',
              input: {
                title: 'Confirm $98 Grocery Checkout',
                question: 'Place $98 grocery delivery for Thursday evening?',
                details: 'Nut-free cart assembled by Home Chef.',
                riskTier: 2,
                target: 'parents:either',
              },
            },
          ],
          usage: { input_tokens: 95, output_tokens: 45 },
        });
      }

      return makeJsonResponse({
        model: 'claude-sonnet-4-20250514',
        content: [{ type: 'text', text: 'Acknowledged.' }],
        usage: { input_tokens: 50, output_tokens: 10 },
      });
    });

    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'test-runner-key',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    // Enable Anthropic so BotRunner invokes our mocked fetch
    hub.secretStore.setProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-test-runner-key-1234',
      enabled: true,
    });

    const addr = await hub.start();
    try {
      // 1. Child chats with scheduler in family:shared -> system prompt MUST include shared memory and NEVER parents secret!
      const chatRes1 = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'Please save soccer note for Saturday' }),
      });
      expect(chatRes1.status).toBe(201);
      const chat1 = (await chatRes1.json()) as {
        createdMemories: Array<{ id: string; title: string }>;
        undoableActions: Array<{ auditId: string }>;
      };

      expect(capturedSystemPrompts[0]).toContain('Household Allergy Guardrail');
      expect(capturedSystemPrompts[0]).not.toContain('Emergency Fund Target');
      expect(capturedSystemPrompts[0]).not.toContain('$18,000');

      // Tier 1 memory created with undoable audit ID
      expect(chat1.createdMemories).toHaveLength(1);
      expect(chat1.undoableActions).toHaveLength(1);
      const undoAuditId = chat1.undoableActions[0]!.auditId;

      // Verify memory exists in family:shared
      const memBeforeRes = await fetch(`${addr.url}/api/memory`, {
        headers: {
          'x-member-id': 'leo',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
      });
      const memBefore = (await memBeforeRes.json()) as { entries: Array<{ title: string }> };
      expect(memBefore.entries.some((e) => e.title === 'Saturday Cleats')).toBe(true);

      // 2. Call POST /api/audit/:id/undo -> 1-tap rollback deletes the bot-added memory!
      const undoRes = await fetch(`${addr.url}/api/audit/${undoAuditId}/undo`, {
        method: 'POST',
        headers: { 'x-member-id': 'leo' },
      });
      expect(undoRes.status).toBe(200);

      const memAfterRes = await fetch(`${addr.url}/api/memory`, {
        headers: {
          'x-member-id': 'leo',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
      });
      const memAfter = (await memAfterRes.json()) as { entries: Array<{ title: string }> };
      expect(memAfter.entries.some((e) => e.title === 'Saturday Cleats')).toBe(false);

      // 3. Tier 2 action automatically pauses and creates a targeted Needs You Item (parents:either)
      const chatRes2 = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'maya',
          'x-bot-id': 'home-chef',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'Please order groceries for Thursday' }),
      });
      expect(chatRes2.status).toBe(201);
      const chat2 = (await chatRes2.json()) as {
        createdItems: Array<{
          id: string;
          status: string;
          needsYou?: { target: string; riskTier: number };
        }>;
      };
      expect(chat2.createdItems).toHaveLength(1);
      expect(chat2.createdItems[0]?.status).toBe('needs_you');
      expect(chat2.createdItems[0]?.needsYou?.target).toBe('parents:either');
      expect(chat2.createdItems[0]?.needsYou?.riskTier).toBe(2);
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 2 — Encrypted SecretStore, Masked Responses & Parents-Only 403 Enforcement', () => {
  it('encrypts secrets at rest with AES-256-GCM, returns masked-only keys, and returns 403 to non-parents', async () => {
    const tmp = createTempDir('family-os-secrets-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      masterKey: 'deterministic-vault-key-32bytes!',
    });

    const addr = await hub.start();
    try {
      const secretKey = 'sk-ant-super-secret-plaintext-987654';

      // Non-parents (teen, child, kiosk) receive 403 on settings, usage, and pairing invite endpoints
      for (const nonParent of ['maya', 'leo', 'kiosk']) {
        const getProv = await fetch(`${addr.url}/api/settings/providers`, {
          headers: { 'x-member-id': nonParent },
        });
        expect(getProv.status).toBe(403);

        const putProv = await fetch(`${addr.url}/api/settings/providers/anthropic`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'x-member-id': nonParent },
          body: JSON.stringify({ apiKey: secretKey }),
        });
        expect(putProv.status).toBe(403);

        const usageRes = await fetch(`${addr.url}/api/usage/summary`, {
          headers: { 'x-member-id': nonParent },
        });
        expect(usageRes.status).toBe(403);

        const inviteRes = await fetch(`${addr.url}/api/pairing/invites`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-member-id': nonParent },
          body: JSON.stringify({ memberId: 'leo', deviceLabel: 'Unauthorized Tablet' }),
        });
        expect(inviteRes.status).toBe(403);
      }

      // Parent saves Anthropic key -> encrypted at rest
      const putOk = await fetch(`${addr.url}/api/settings/providers/anthropic`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ apiKey: secretKey }),
      });
      expect(putOk.status).toBe(200);

      // Verify disk file does NOT contain plaintext secret!
      const rawDisk = fs.readFileSync(path.join(tmp, 'secrets.enc.json'), 'utf8');
      expect(rawDisk).toContain('"aes-256-gcm"');
      expect(rawDisk).not.toContain(secretKey);
      expect(rawDisk).not.toContain('super-secret-plaintext');

      // GET /api/settings/providers returns ONLY masked key, NEVER plaintext
      const getOk = await fetch(`${addr.url}/api/settings/providers`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(getOk.status).toBe(200);
      const rawBody = await getOk.text();
      expect(rawBody).not.toContain(secretKey);
      const parsed = JSON.parse(rawBody) as {
        providers: Array<{ provider: string; configured: boolean; maskedKey: string | null }>;
      };
      const anthro = parsed.providers.find((p) => p.provider === 'anthropic');
      expect(anthro?.configured).toBe(true);
      expect(anthro?.maskedKey).toBe('sk-a••••7654');

      // Re-opening SecretStore with the same masterKey decrypts accurately
      const reopened = new SecretStore({
        dataDir: tmp,
        masterKey: 'deterministic-vault-key-32bytes!',
      });
      expect(reopened.getProviderConfig('anthropic')?.apiKey).toBe(secretKey);

      // Parent deletes provider
      const delRes = await fetch(`${addr.url}/api/settings/providers/anthropic`, {
        method: 'DELETE',
        headers: { 'x-member-id': 'mom' },
      });
      expect(delRes.status).toBe(200);
      expect(reopened.getProviderConfig('anthropic')).toBeNull();
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 2 — QR Pairing Lifecycle & WebSocket Cross-Space Isolation', () => {
  it('generates valid local SVG QR codes without external requests', () => {
    const url = 'http://192.168.1.42:4848/mobile?pair=ABCD-EFGH-2345';
    const matrix = encodeQrMatrix(url);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    // Top-left 7x7 finder pattern outer corners must be dark
    expect(matrix[0]?.[0]).toBe(true);
    expect(matrix[0]?.[6]).toBe(true);
    expect(matrix[6]?.[0]).toBe(true);
    expect(matrix[3]?.[3]).toBe(true);

    const svg = generateQrSvg(url);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain('<path d="');
    expect(svg.endsWith('</svg>')).toBe(true);
  });

  it('completes full QR pairing lifecycle (invite -> claim -> bearer auth -> revoke -> 401) and isolates WebSockets across spaces', async () => {
    const tmp = createTempDir('family-os-pairing-ws-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'pairing-ws-test-key',
    });

    const addr = await hub.start();
    try {
      // 1. Parent creates QR pairing invite for Leo (child)
      const inviteRes = await fetch(`${addr.url}/api/pairing/invites`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ memberId: 'leo', deviceLabel: "Leo's iPad" }),
      });
      expect(inviteRes.status).toBe(201);
      const inviteData = (await inviteRes.json()) as {
        code: string;
        pairingUrl: string;
        qrSvg: string;
      };
      expect(inviteData.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(inviteData.pairingUrl).toContain('/mobile?pair=');
      expect(inviteData.qrSvg).toContain('<svg ');

      // 2. Claim invite -> receives signed device bearer token
      const claimRes = await fetch(`${addr.url}/api/pairing/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: inviteData.code }),
      });
      expect(claimRes.status).toBe(200);
      const claimed = (await claimRes.json()) as {
        token: string;
        device: { id: string; memberId: string };
        member: { id: string; role: string };
      };
      expect(claimed.token.startsWith('fos_dev.')).toBe(true);
      expect(claimed.member.id).toBe('leo');

      // Single-use: claiming the same invite again MUST fail with 401
      const secondClaim = await fetch(`${addr.url}/api/pairing/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: inviteData.code }),
      });
      expect(secondClaim.status).toBe(401);

      // 3. Bearer auth works & ignores spoofed x-member-id header
      const leoProfilesRes = await fetch(`${addr.url}/api/profiles`, {
        headers: {
          authorization: `Bearer ${claimed.token}`,
          'x-member-id': 'mom', // Spoof attempt MUST be ignored!
        },
      });
      expect(leoProfilesRes.status).toBe(200);
      const leoProfiles = (await leoProfilesRes.json()) as {
        authMode: string;
        authenticatedMemberId: string;
        members: Array<{ id: string }>;
      };
      expect(leoProfiles.authMode).toBe('bearer');
      expect(leoProfiles.authenticatedMemberId).toBe('leo');
      expect(leoProfiles.members.map((m) => m.id)).toEqual(['leo']);

      // Leo with bearer token attempting parents-only endpoint gets 403
      const leoSecretAttempt = await fetch(`${addr.url}/api/settings/providers`, {
        headers: { authorization: `Bearer ${claimed.token}`, 'x-member-id': 'mom' },
      });
      expect(leoSecretAttempt.status).toBe(403);

      // 4. WebSocket Cross-Space Isolation Test!
      // Connect Leo via his paired Bearer token AND Mom via parent loopback session
      const leoWs = await openWsAndCollect(
        `${addr.wsUrl}?token=${encodeURIComponent(claimed.token)}`
      );
      const momWs = await openWsAndCollect(`${addr.wsUrl}?memberId=mom`);

      try {
        await leoWs.waitForEvent((e) => e.type === 'hub:ready');
        await momWs.waitForEvent((e) => e.type === 'hub:ready');

        // Trigger sensitive events in `family:parents`
        const parentsMemRes = await fetch(`${addr.url}/api/memory`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'mom',
            'x-bot-id': 'household-cfo',
            'x-space-id': 'family:parents',
          },
          body: JSON.stringify({
            title: 'Parents Secret Tax PIN',
            content: 'IRS e-file PIN 994411',
          }),
        });
        expect(parentsMemRes.status).toBe(201);

        const parentsChatRes = await fetch(`${addr.url}/api/chat`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'mom',
            'x-bot-id': 'household-cfo',
            'x-space-id': 'family:parents',
          },
          body: JSON.stringify({ content: 'Review confidential savings balance' }),
        });
        expect(parentsChatRes.status).toBe(201);

        // Mom MUST receive both family:parents events
        await momWs.waitForEvent(
          (e) => e.type === 'memory.changed' && e.spaceId === 'family:parents'
        );
        await momWs.waitForEvent(
          (e) => e.type === 'chat.message' && e.spaceId === 'family:parents'
        );

        // Now trigger a `family:shared` event as a barrier/marker
        const sharedMemRes = await fetch(`${addr.url}/api/memory`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'mom',
            'x-bot-id': 'scheduler',
            'x-space-id': 'family:shared',
          },
          body: JSON.stringify({
            title: 'Pizza Friday',
            content: 'Homemade margherita pizza at 6 PM',
          }),
        });
        expect(sharedMemRes.status).toBe(201);

        // Leo MUST receive the `family:shared` event
        const leoSharedEvt = await leoWs.waitForEvent(
          (e) => e.type === 'memory.changed' && e.spaceId === 'family:shared'
        );
        expect(leoSharedEvt.spaceId).toBe('family:shared');

        // CRITICAL INVARIANT: Leo's live WebSocket MUST NEVER have received ANY `family:parents` event!
        const leakedEvents = leoWs.events.filter((e) => e.spaceId === 'family:parents');
        expect(leakedEvents).toEqual([]);
        expect(JSON.stringify(leoWs.events)).not.toContain('994411');
        expect(JSON.stringify(leoWs.events)).not.toContain('Parents Secret Tax PIN');

        // 5. Revoke Leo's paired device -> WebSocket disconnects immediately & HTTP returns 401
        const revokeRes = await fetch(`${addr.url}/api/pairing/devices/${claimed.device.id}`, {
          method: 'DELETE',
          headers: { 'x-member-id': 'mom' },
        });
        expect(revokeRes.status).toBe(200);

        const closeCode = await leoWs.waitForClose();
        expect(closeCode).toBe(4401);

        const afterRevokeRes = await fetch(`${addr.url}/api/profiles`, {
          headers: { authorization: `Bearer ${claimed.token}` },
        });
        expect(afterRevokeRes.status).toBe(401);
      } finally {
        leoWs.ws.close();
        momWs.ws.close();
      }
    } finally {
      await hub.stop();
    }
  });
});
