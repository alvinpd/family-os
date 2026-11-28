import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccessContext } from '@family-os/shared';
import {
  AccessDeniedError,
  FamilyOsHub,
  PinLockedError,
  SupervisionLimitError,
} from '../index.js';

const TEMPLATES_DIR = path.resolve(__dirname, '../../../../templates/bots');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAnthropicTextResponse(text: string, toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = []): Response {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text }];
  for (const tu of toolUses) {
    content.push({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input });
  }
  return new Response(
    JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      content,
      usage: { input_tokens: 60, output_tokens: 30 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('Phase 4.1 — Host Profile Security: PIN Hashing, Lockout, Idle Auto-Lock & Tier 3 Step-Up', () => {
  it('hashes PINs with salted scrypt (no plaintext), locks out after 5 failures, auto-locks on idle, and enforces fresh PIN for Tier 3', async () => {
    const tmp = createTempDir('family-os-p4-sec-');
    let nowMs = Date.parse('2026-11-28T14:00:00.000Z');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'p4-security-test-key',
      automationTickIntervalMs: 0,
      clock: () => new Date(nowMs),
    });

    const addr = await hub.start();
    try {
      const mom = hub.repository.getMember('mom')!;
      const maya = hub.repository.getMember('maya')!;
      const leo = hub.repository.getMember('leo')!;

      // 1. Validation & salted scrypt hashing (no plaintext stored anywhere on disk or DB)
      expect(() => hub.pinAuthManager.setPin(mom, 'mom', '12')).toThrow();
      expect(() => hub.pinAuthManager.setPin(mom, 'mom', 'abcd')).toThrow();
      expect(() => hub.pinAuthManager.setPin(mom, 'mom', '123456789')).toThrow();

      hub.pinAuthManager.setPin(mom, 'mom', '7391');
      hub.pinAuthManager.setPin(mom, 'dad', '7391');
      hub.pinAuthManager.setPin(mom, 'maya', '2468');

      // Non-parent cannot set another member's PIN; can change own PIN only with currentPin
      expect(() => hub.pinAuthManager.setPin(maya, 'leo', '9999')).toThrow(AccessDeniedError);
      expect(() => hub.pinAuthManager.setPin(maya, 'maya', '1357')).toThrow();
      hub.pinAuthManager.setPin(maya, 'maya', '1357', { currentPin: '2468' });

      const pinRows = hub.db.all<{ member_id: string; pin_hash: string; pin_salt: string }>(
        'SELECT member_id, pin_hash, pin_salt FROM member_pins'
      );
      const momPinRow = pinRows.find((r) => r.member_id === 'mom')!;
      const dadPinRow = pinRows.find((r) => r.member_id === 'dad')!;
      expect(momPinRow.pin_hash).not.toBe('7391');
      expect(momPinRow.pin_hash.length).toBe(128);
      // Random salt guarantees identical PINs produce distinct digests
      expect(momPinRow.pin_salt).not.toBe(dadPinRow.pin_salt);
      expect(momPinRow.pin_hash).not.toBe(dadPinRow.pin_hash);

      // Plaintext PINs must not appear in household.db raw bytes
      const rawDbBytes = fs.readFileSync(path.join(tmp, 'household.db'));
      expect(rawDbBytes.toString('utf8')).not.toContain('7391');
      expect(rawDbBytes.toString('utf8')).not.toContain('1357');

      // 2. Without PIN unlock, requesting Mom's profile drops to locked family:shared clearance (403 on parents)
      const lockedParentsRes = await fetch(`${addr.url}/api/items?spaceId=family:parents`, {
        headers: { 'x-member-id': 'mom', 'x-bot-id': 'household-cfo' },
      });
      expect(lockedParentsRes.status).toBe(403);

      // 3. Rate-limit failed PIN attempts (5 failures -> lockout backoff)
      for (let i = 0; i < 4; i++) {
        const failRes = await fetch(`${addr.url}/api/auth/unlock`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ memberId: 'mom', pin: '0000' }),
        });
        expect(failRes.status).toBe(401);
      }

      const fifthFail = await fetch(`${addr.url}/api/auth/unlock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'mom', pin: '0000' }),
      });
      expect(fifthFail.status).toBe(429);

      // Even the CORRECT PIN is rejected while locked out
      const duringLockout = await fetch(`${addr.url}/api/auth/unlock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'mom', pin: '7391' }),
      });
      expect(duringLockout.status).toBe(429);
      expect(() => hub.pinAuthManager.verifyPin('mom', '7391')).toThrow(PinLockedError);

      // Audit log captured failures without leaking attempted PIN
      const logsDuringLock = hub.repository.listAuditLogs(mom, 30);
      expect(logsDuringLock.some((l) => l.action === 'security:pin:verify' && l.outcome === 'denied')).toBe(true);
      expect(JSON.stringify(logsDuringLock)).not.toContain('7391');
      expect(JSON.stringify(logsDuringLock)).not.toContain('0000');

      // Advance past 5-minute default lockout backoff -> correct PIN succeeds!
      nowMs += 305_000;
      await fetch(`${addr.url}/api/security/settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-host-session': (
            await (
              await fetch(`${addr.url}/api/auth/unlock`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ memberId: 'mom', pin: '7391' }),
              })
            ).json() as { token: string }
          ).token,
        },
        body: JSON.stringify({
          idleTimeoutMs: 5_000,
          tier3FreshPinWindowMs: 1_000,
        }),
      });

      // 4. Fresh PIN window for Tier 3 (lock.unlock & Tier 3 NeedsYou approval)
      const unlockRes = await fetch(`${addr.url}/api/auth/unlock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'mom', pin: '7391' }),
      });
      expect(unlockRes.status).toBe(200);
      const unlocked = (await unlockRes.json()) as {
        token: string;
        session: { locked: boolean; effectiveClearance: string[] };
      };
      expect(unlocked.session.locked).toBe(false);
      expect(unlocked.session.effectiveClearance).toContain('family:parents');

      // Parent can access family:parents while session is active
      const parentsOk = await fetch(`${addr.url}/api/items?spaceId=family:parents`, {
        headers: {
          'x-member-id': 'mom',
          'x-bot-id': 'household-cfo',
          'x-host-session': unlocked.token,
        },
      });
      expect(parentsOk.status).toBe(200);

      // Advance 2 seconds (< 5s idleTimeoutMs, > 1s tier3FreshPinWindowMs) and touch session
      nowMs += 2_000;
      const keepAlive = await fetch(`${addr.url}/api/items?spaceId=family:parents`, {
        headers: {
          'x-member-id': 'mom',
          'x-bot-id': 'household-cfo',
          'x-host-session': unlocked.token,
        },
      });
      expect(keepAlive.status).toBe(200);

      // Stale PIN -> Tier 3 lock.unlock MUST pause for fresh PIN even if caller passes verifiedWithPin: true!
      const staleTier3 = await fetch(`${addr.url}/api/connectors/home-assistant/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'home-ops',
          'x-space-id': 'family:shared',
          'x-host-session': unlocked.token,
        },
        body: JSON.stringify({
          toolName: 'lock.unlock',
          args: { entity_id: 'lock.front_door' },
          verifiedWithPin: true,
        }),
      });
      expect(staleTier3.status).toBe(202);

      // Tier 3 NeedsYou approval also fails without fresh PIN
      const parentsItems = (await keepAlive.json()) as { items: Array<{ id: string }> };
      const campItem = parentsItems.items[0]!;
      const staleApprove = await fetch(`${addr.url}/api/items/${campItem.id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'household-cfo',
          'x-space-id': 'family:parents',
          'x-host-session': unlocked.token,
        },
        body: JSON.stringify({ optionId: 'approve_deposit', verifiedWithPin: true }),
      });
      expect(staleApprove.status).toBe(403);

      // Step-up confirmation refreshes Tier 3 window -> lock.unlock succeeds (200)!
      const stepUpRes = await fetch(`${addr.url}/api/auth/step-up`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-host-session': unlocked.token,
        },
        body: JSON.stringify({ pin: '7391' }),
      });
      expect(stepUpRes.status).toBe(200);

      const freshTier3 = await fetch(`${addr.url}/api/connectors/home-assistant/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'home-ops',
          'x-space-id': 'family:shared',
          'x-host-session': unlocked.token,
        },
        body: JSON.stringify({
          toolName: 'lock.unlock',
          args: { entity_id: 'lock.front_door' },
        }),
      });
      expect(freshTier3.status).toBe(200);

      // 5. Idle auto-lock: advance past 5s idle timeout -> session drops back to family:shared
      nowMs += 6_000;
      const afterIdleParents = await fetch(`${addr.url}/api/items?spaceId=family:parents`, {
        headers: {
          'x-member-id': 'mom',
          'x-bot-id': 'household-cfo',
          'x-host-session': unlocked.token,
        },
      });
      expect(afterIdleParents.status).toBe(403);

      const afterIdlePrivate = await fetch(`${addr.url}/api/items?spaceId=member:mom:private`, {
        headers: {
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-host-session': unlocked.token,
        },
      });
      expect(afterIdlePrivate.status).toBe(403);

      const afterIdleShared = await fetch(`${addr.url}/api/items?spaceId=family:shared`, {
        headers: {
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-host-session': unlocked.token,
        },
      });
      expect(afterIdleShared.status).toBe(200);

      const auditAfterIdle = hub.repository.listAuditLogs(mom, 40);
      expect(auditAfterIdle.some((e) => e.action === 'security:session:idle_lock')).toBe(true);
      expect(leo.role).toBe('child');
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 4.2 — Kid/Teen Supervision, Socratic Tutor Guardrails & Weekly Study Summary', () => {
  it('enforces Tutor hint mode & tool restrictions in code, enforces allowed bots/quiet hours/daily cap in BotRunner, and restricts study summary to parents (403 for kids)', async () => {
    const tmp = createTempDir('family-os-p4-tutor-');
    let nowMs = Date.parse('2026-11-28T16:00:00'); // 16:00 local time
    const capturedRequests: Array<{ system: string; tools: Array<{ name: string }> }> = [];

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        system?: string;
        tools?: Array<{ name: string }>;
        messages?: Array<{ role: string; content: string }>;
      };
      capturedRequests.push({
        system: payload.system ?? '',
        tools: payload.tools ?? [],
      });
      const lastUser =
        [...(payload.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';

      if (lastUser.includes('7 * 8')) {
        // Adversarial LLM tries to give direct final answer AND call disallowed tools!
        return makeAnthropicTextResponse('The final answer is 56.', [
          {
            id: 'tu_bad_1',
            name: 'send_email',
            input: { to: 'teacher@example.com', body: 'test' },
          },
          {
            id: 'tu_bad_2',
            name: 'handoff_to_bot',
            input: { toBotId: 'scheduler', subject: 'x', body: 'y' },
          },
        ]);
      }

      if (lastUser.includes('essay')) {
        return makeAnthropicTextResponse(
          'Here is your complete essay: Photosynthesis is the biological process by which green plants transform sunlight into chemical energy. ' +
            'In conclusion, chlorophyll captures photons in chloroplasts to produce glucose and oxygen for ecosystems across Earth.'
        );
      }

      return makeAnthropicTextResponse(
        'Great start! Think about how splitting 8 into 4 + 4 can help you step through the multiplication.'
      );
    });

    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: false,
      masterKey: 'p4-tutor-key',
      fetchImpl: mockFetch as unknown as typeof fetch,
      automationTickIntervalMs: 0,
      clock: () => new Date(nowMs),
    });

    hub.secretStore.setProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-tutor-test-key',
      enabled: true,
    });

    const addr = await hub.start();
    try {
      const mom = hub.repository.getMember('mom')!;
      const leo = hub.repository.getMember('leo')!;
      const maya = hub.repository.getMember('maya')!;
      const tutorManifest = hub.botLoader.loadBot('tutor').manifest;

      // 1. Tutor hint-mode response filter + code-enforced tool restrictions for child (Leo)
      const directRes = await hub.botRunner.runChat({
        member: leo,
        botId: 'tutor',
        activeSpace: 'kids:study',
        content: 'What is 7 * 8 for my multiplication homework?',
        now: new Date(nowMs),
      });

      expect(directRes.guardrailTriggered?.kind).toBe('tutor_hint_filter');
      expect(directRes.botReply.content).not.toContain('56');
      expect(directRes.botReply.content).toContain('Socratic Hint Mode');

      // LLM only received the 3 allowed study tools
      const sentToolNames = capturedRequests[0]!.tools.map((t) => t.name).sort();
      expect(sentToolNames).toEqual(['create_item', 'remember_fact', 'search_memory']);
      expect(capturedRequests[0]!.system).toContain('Code-Enforced Socratic Tutor Guardrails');

      // Disallowed tool calls returned by LLM were blocked in code
      expect(directRes.toolResults.every((r) => r.outcome === 'denied')).toBe(true);
      expect(directRes.toolResults.map((r) => r.toolName)).toEqual(['send_email', 'handoff_to_bot']);

      // Essay generation is also filtered in hint mode
      const essayRes = await hub.botRunner.runChat({
        member: leo,
        botId: 'tutor',
        activeSpace: 'kids:study',
        content: 'Write a 5 paragraph essay about photosynthesis',
        now: new Date(nowMs + 5 * 60_000),
      });
      expect(essayRes.guardrailTriggered?.kind).toBe('tutor_hint_filter');
      expect(essayRes.botReply.content).not.toContain('In conclusion');

      // Vault write and smart home connector are blocked for Tutor
      await expect(
        hub.vault.uploadDocument(
          leo,
          {
            filename: 'notes.txt',
            mimeType: 'text/plain',
            spaceId: 'kids:study',
            content: Buffer.from('study notes'),
          },
          { bot: tutorManifest, emitEvent: false }
        )
      ).rejects.toThrow(AccessDeniedError);

      const haConnRes = await hub.connectorGateway.invokeConnectorTool(
        { member: leo, bot: tutorManifest, activeSpace: 'kids:study' },
        'home-assistant',
        'light.turn_on',
        { entity_id: 'light.living_room' }
      );
      expect(haConnRes.outcome).toBe('denied');

      // 2. Parent-configurable per-child limits enforced server-side in BotRunner
      const limitPut = await fetch(`${addr.url}/api/supervision/limits/leo`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          allowedBots: ['tutor'],
          quietHours: { enabled: true, startTime: '21:00', endTime: '07:00' },
          dailyMessageCap: 3,
          tutorHintMode: true,
        }),
      });
      expect(limitPut.status).toBe(200);

      // Disallowed bot (scheduler) -> 403 SupervisionLimitError
      await expect(
        hub.botRunner.runChat({
          member: leo,
          botId: 'scheduler',
          activeSpace: 'family:shared',
          content: 'Check soccer time',
        })
      ).rejects.toThrow(SupervisionLimitError);

      const blockedBotHttp = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'Hi scheduler' }),
      });
      expect(blockedBotHttp.status).toBe(403);

      // 3rd allowed message today hits cap (Leo already sent 2 messages above!)
      nowMs += 10 * 60_000;
      const thirdOk = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'tutor',
          'x-space-id': 'kids:study',
        },
        body: JSON.stringify({ content: 'Help me practice fractions 1/2 + 1/4' }),
      });
      expect(thirdOk.status).toBe(201);

      // 4th message on same day -> 403 daily cap!
      const fourthCapped = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'tutor',
          'x-space-id': 'kids:study',
        },
        body: JSON.stringify({ content: 'One more question' }),
      });
      expect(fourthCapped.status).toBe(403);

      // Quiet hours enforcement (22:30 next day -> blocked even though new day resets cap!)
      nowMs = Date.parse('2026-11-29T22:30:00');
      const quietBlocked = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'tutor',
          'x-space-id': 'kids:study',
        },
        body: JSON.stringify({ content: 'Late night math question' }),
      });
      expect(quietBlocked.status).toBe(403);

      // Next morning at 08:00 -> allowed again!
      nowMs = Date.parse('2026-11-30T08:00:00');
      const morningOk = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'tutor',
          'x-space-id': 'kids:study',
        },
        body: JSON.stringify({ content: 'Morning fractions practice' }),
      });
      expect(morningOk.status).toBe(201);

      // 3. Weekly Study Summary endpoint returns 403 to child/teen/kiosk and 200 to parents
      for (const nonParent of ['leo', 'maya', 'kiosk']) {
        const res = await fetch(`${addr.url}/api/study/summary`, {
          headers: { 'x-member-id': nonParent },
        });
        expect(res.status).toBe(403);
      }

      // Add a confidential parent memory to confirm zero leakage into study summary
      const cfo = hub.botLoader.loadBot('household-cfo').manifest;
      const parentsCtx: AccessContext = { member: mom, bot: cfo, activeSpace: 'family:parents' };
      hub.repository.addMemoryEntry(parentsCtx, {
        title: 'Secret Tax Audit',
        content: 'Confidential parents-only IRS note.',
      });

      const summaryRes = await fetch(`${addr.url}/api/study/summary`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(summaryRes.status).toBe(200);
      const rawSummary = await summaryRes.text();
      expect(rawSummary).not.toContain('Confidential parents-only');

      const summary = JSON.parse(rawSummary) as {
        totalSessions: number;
        totalMinutes: number;
        students: Array<{
          memberId: string;
          sessionCount: number;
          messageCount: number;
          hintInterventions: number;
          topics: string[];
        }>;
      };
      const leoStats = summary.students.find((s) => s.memberId === 'leo')!;
      expect(leoStats.messageCount).toBe(4);
      expect(leoStats.sessionCount).toBeGreaterThanOrEqual(2);
      expect(leoStats.hintInterventions).toBe(2);
      expect(leoStats.topics).toContain('Multiplication');
      expect(leoStats.topics).toContain('Fractions');
      expect(maya.role).toBe('teen');
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 4.3 — Kitchen Kiosk Mode: Clamped Clearance, Chores & Timed Elevation', () => {
  it('clamps kiosk to family:shared without caching private data, checks off chores by avatar tap, and auto-expires parent PIN elevation', async () => {
    const tmp = createTempDir('family-os-p4-kiosk-');
    let nowMs = Date.parse('2026-11-28T17:00:00.000Z');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'p4-kiosk-key',
      automationTickIntervalMs: 0,
      clock: () => new Date(nowMs),
    });

    const addr = await hub.start();
    try {
      const mom = hub.repository.getMember('mom')!;
      hub.pinAuthManager.setPin(mom, 'mom', '5588');

      // 1. Kiosk cannot access family:parents, member private spaces, or parent settings/backup/study
      for (const blockedPath of [
        '/api/items?spaceId=family:parents&botId=household-cfo',
        '/api/memory?spaceId=family:parents&botId=household-cfo',
        '/api/items?spaceId=member:mom:private&botId=scheduler',
        '/api/settings/providers',
        '/api/backup/status',
        '/api/study/summary',
      ]) {
        const res = await fetch(`${addr.url}${blockedPath}`, {
          headers: { 'x-member-id': 'kiosk' },
        });
        expect(res.status).toBe(403);
      }

      // 2. Kiosk dashboard strictly returns family:shared data + no-store headers + shared-only Needs You count
      const dashRes = await fetch(`${addr.url}/api/kiosk/dashboard`, {
        headers: { 'x-member-id': 'kiosk' },
      });
      expect(dashRes.status).toBe(200);
      expect(dashRes.headers.get('cache-control')).toContain('no-store');
      const dashRaw = await dashRes.text();
      // Must NEVER leak parents-only seeded items (e.g. $650 Camp Deposit or $18,000 reserve)
      expect(dashRaw).not.toContain('Camp Deposit');
      expect(dashRaw).not.toContain('$18,000');
      // Must NEVER leak work calendar confidential titles
      expect(dashRaw).not.toContain('Confidential Q4 Board Budget Review');

      const dash = JSON.parse(dashRaw) as {
        clearance: string[];
        dinnerPlan: { title: string };
        groceryList: Array<{ text: string }>;
        chores: Array<{ id: string; assignedMemberId: string; completed: boolean }>;
        openNeedsYouCount: number;
      };
      expect(dash.clearance).toEqual(['family:shared']);
      expect(dash.dinnerPlan.title).toContain('Lemon Herb Chicken');
      expect(dash.groceryList.length).toBeGreaterThan(0);
      // Seeded demo has 1 needs_you in family:shared and 1 in family:parents -> kiosk sees ONLY 1!
      expect(dash.openNeedsYouCount).toBe(1);

      // 3. Avatar tap chore check-off (Tier 1)
      const leoChore = dash.chores.find((c) => c.assignedMemberId === 'leo')!;
      expect(leoChore.completed).toBe(false);

      // Mismatched avatar (Maya tapping Leo's chore) is rejected (403)
      const wrongAvatar = await fetch(`${addr.url}/api/kiosk/chores/${leoChore.id}/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'kiosk' },
        body: JSON.stringify({ avatarMemberId: 'maya' }),
      });
      expect(wrongAvatar.status).toBe(403);

      // Matching avatar (Leo tapping his own chore) succeeds
      const toggleOk = await fetch(`${addr.url}/api/kiosk/chores/${leoChore.id}/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'kiosk' },
        body: JSON.stringify({ avatarMemberId: 'leo' }),
      });
      expect(toggleOk.status).toBe(200);
      const toggled = (await toggleOk.json()) as { chore: { completed: boolean } };
      expect(toggled.chore.completed).toBe(true);

      // 4. Parent PIN elevation for time-limited window, then automatic expiry back to family:shared
      const badElevate = await fetch(`${addr.url}/api/kiosk/elevate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'kiosk' },
        body: JSON.stringify({ parentMemberId: 'leo', pin: '5588' }),
      });
      expect(badElevate.status).toBe(403);

      const elevateRes = await fetch(`${addr.url}/api/kiosk/elevate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'kiosk' },
        body: JSON.stringify({ parentMemberId: 'mom', pin: '5588', durationMs: 2_000 }),
      });
      expect(elevateRes.status).toBe(200);
      const elevated = (await elevateRes.json()) as {
        token: string;
        elevation: { active: boolean; parentMemberId: string };
      };
      expect(elevated.elevation.active).toBe(true);
      expect(elevated.elevation.parentMemberId).toBe('mom');

      // Elevated kiosk can briefly access family:parents
      const elevatedParentsRes = await fetch(
        `${addr.url}/api/items?spaceId=family:parents&botId=household-cfo`,
        {
          headers: {
            'x-member-id': 'kiosk',
            'x-kiosk-elevation': elevated.token,
          },
        }
      );
      expect(elevatedParentsRes.status).toBe(200);

      // Advance past elevation window -> automatically reverts to family:shared (403 on parents)
      nowMs += 3_000;
      const expiredParentsRes = await fetch(
        `${addr.url}/api/items?spaceId=family:parents&botId=household-cfo`,
        {
          headers: {
            'x-member-id': 'kiosk',
            'x-kiosk-elevation': elevated.token,
          },
        }
      );
      expect(expiredParentsRes.status).toBe(403);

      const logs = hub.repository.listAuditLogs(mom, 40);
      expect(logs.some((l) => l.action === 'kiosk:elevation:start' && l.outcome === 'allowed')).toBe(true);
      expect(logs.some((l) => l.action === 'kiosk:elevation:expired' && l.outcome === 'allowed')).toBe(true);
      expect(logs.some((l) => l.action === 'kiosk:chore:toggle' && l.outcome === 'allowed')).toBe(true);
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 4.4 — Encrypted Backup & Restore (SQLite Online Backup, AES-256-GCM, Integrity & Retention)', () => {
  it('backs up full data dir with zero plaintext, verifies & restores with safety copy, rejects wrong passphrase/tampering, and prunes retention', async () => {
    const dataDir = createTempDir('family-os-p4-bak-data-');
    const backupTargetDir = createTempDir('family-os-p4-bak-cloud-');
    const passphrase = 'correct-horse-battery-staple-backup';
    const wrongPassphrase = 'wrong-passphrase-attempt';

    let nowMs = Date.parse('2026-11-28T01:55:00.000Z');
    const hub = new FamilyOsHub({
      dataDir,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      automationTickIntervalMs: 0,
      clock: () => new Date(nowMs),
    });

    const addr = await hub.start();
    try {
      const mom = hub.repository.getMember('mom')!;

      // Populate DB memory, secret provider key, bot custom MEMORY.md, and encrypted vault doc
      const cfo = hub.botLoader.loadBot('household-cfo').manifest;
      hub.repository.addMemoryEntry(
        { member: mom, bot: cfo, activeSpace: 'family:parents' },
        {
          title: 'Safe Deposit Box Combo',
          content: 'BANK-SAFE-ALPHA-9921',
          tags: ['safe'],
        }
      );
      hub.secretStore.setProviderConfig({
        provider: 'anthropic',
        apiKey: 'sk-ant-backup-secret-key-999111',
        enabled: true,
      });
      hub.botLoader.updateMemoryMd('scheduler', '# Scheduler Memory\nUNIQUE_BOT_MEM_MARKER_4422\n');
      const vaultDoc = await hub.vault.uploadDocument(
        mom,
        {
          filename: 'backup-check-doc.txt',
          mimeType: 'text/plain',
          spaceId: 'family:parents',
          content: Buffer.from('VAULT_SECRET_PAYLOAD_7788', 'utf8'),
          tags: ['backup-test'],
        },
        { emitEvent: false }
      );

      // 1. Non-parents get 403 on backup endpoints
      for (const nonParent of ['leo', 'maya', 'kiosk']) {
        expect(
          (await fetch(`${addr.url}/api/backup/status`, { headers: { 'x-member-id': nonParent } }))
            .status
        ).toBe(403);
        expect(
          (
            await fetch(`${addr.url}/api/backup/run`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-member-id': nonParent },
              body: JSON.stringify({ passphrase }),
            })
          ).status
        ).toBe(403);
      }

      // 2. Configure target dir & nightly schedule
      const cfgRes = await fetch(`${addr.url}/api/backup/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          targetDir: backupTargetDir,
          enabled: true,
          cronExpr: '0 2 * * *',
          retentionCount: 2,
          passphrase,
        }),
      });
      expect(cfgRes.status).toBe(200);

      // Passphrase MUST NEVER appear in plaintext in household.db or secrets.enc.json
      expect(fs.readFileSync(path.join(dataDir, 'household.db'), 'utf8')).not.toContain(passphrase);
      expect(fs.readFileSync(path.join(dataDir, 'secrets.enc.json'), 'utf8')).not.toContain(
        passphrase
      );

      // 3. Create manual encrypted backup
      const runRes = await fetch(`${addr.url}/api/backup/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ passphrase }),
      });
      expect(runRes.status).toBe(201);
      const runData = (await runRes.json()) as {
        archivePath: string;
        filename: string;
        sizeBytes: number;
        fileCount: number;
      };
      expect(fs.existsSync(runData.archivePath)).toBe(true);
      expect(runData.fileCount).toBeGreaterThanOrEqual(5);

      // Confirm ZERO plaintext in archive bytes
      const archiveBytes = fs.readFileSync(runData.archivePath);
      const archiveText = archiveBytes.toString('utf8');
      expect(archiveText).not.toContain('BANK-SAFE-ALPHA-9921');
      expect(archiveText).not.toContain('sk-ant-backup-secret-key-999111');
      expect(archiveText).not.toContain('UNIQUE_BOT_MEM_MARKER_4422');
      expect(archiveText).not.toContain('VAULT_SECRET_PAYLOAD_7788');
      expect(archiveText).not.toContain(passphrase);

      // 4. Mutate live data after backup
      hub.db.run("DELETE FROM memory_entries WHERE title = 'Safe Deposit Box Combo'");
      hub.botLoader.updateMemoryMd('scheduler', '# Mutated After Backup\nMUTATED_STATE_99\n');
      hub.secretStore.deleteProviderConfig('anthropic');
      hub.vault.deleteDocument(mom, vaultDoc.id);

      // Wrong passphrase MUST fail without restoring or touching live data
      const wrongRes = await fetch(`${addr.url}/api/backup/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ archivePath: runData.archivePath, passphrase: wrongPassphrase }),
      });
      expect(wrongRes.status).toBe(400);
      expect(hub.botLoader.loadBot('scheduler').memoryMd).toContain('MUTATED_STATE_99');

      // Tampered ciphertext MUST be rejected
      const tamperedCipherPath = path.join(backupTargetDir, 'tampered-cipher.fosbak');
      const tamperedCipherBytes = Buffer.from(archiveBytes);
      tamperedCipherBytes[tamperedCipherBytes.byteLength - 5]! ^= 0xff;
      fs.writeFileSync(tamperedCipherPath, tamperedCipherBytes);

      const tamperCipherRes = await fetch(`${addr.url}/api/backup/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ archivePath: tamperedCipherPath, passphrase }),
      });
      expect(tamperCipherRes.status).toBe(400);

      // Tampered header (AAD) MUST also be rejected
      const tamperedHeaderPath = path.join(backupTargetDir, 'tampered-header.fosbak');
      const tamperedHeaderBytes = Buffer.from(archiveBytes);
      tamperedHeaderBytes[24]! ^= 0x01;
      fs.writeFileSync(tamperedHeaderPath, tamperedHeaderBytes);
      const tamperHeaderRes = await fetch(`${addr.url}/api/backup/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ archivePath: tamperedHeaderPath, passphrase }),
      });
      expect(tamperHeaderRes.status).toBe(400);

      // Clean up synthetic tampered files so retention counts real backups accurately
      fs.unlinkSync(tamperedCipherPath);
      fs.unlinkSync(tamperedHeaderPath);

      // 5. Restore with correct passphrase succeeds, restores DB/bots/vault/secrets, and keeps safety copy
      const restoreRes = await fetch(`${addr.url}/api/backup/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ archivePath: runData.archivePath, passphrase }),
      });
      expect(restoreRes.status).toBe(200);
      const restored = (await restoreRes.json()) as {
        restored: boolean;
        safetyCopyDir: string;
        restoredEntries: number;
      };
      expect(restored.restored).toBe(true);
      expect(fs.existsSync(restored.safetyCopyDir)).toBe(true);
      expect(fs.existsSync(path.join(restored.safetyCopyDir, 'household.db'))).toBe(true);
      expect(
        fs.readFileSync(
          path.join(restored.safetyCopyDir, 'bots', 'scheduler', 'MEMORY.md'),
          'utf8'
        )
      ).toContain('MUTATED_STATE_99');

      // Verify restored DB, bots, secrets, and encrypted vault!
      const restoredMemories = hub.repository.listMemoryEntries({
        member: mom,
        bot: cfo,
        activeSpace: 'family:parents',
      });
      expect(restoredMemories.some((m) => m.content.includes('BANK-SAFE-ALPHA-9921'))).toBe(true);
      expect(hub.botLoader.loadBot('scheduler').memoryMd).toContain('UNIQUE_BOT_MEM_MARKER_4422');
      expect(hub.secretStore.getProviderConfig('anthropic')?.apiKey).toBe(
        'sk-ant-backup-secret-key-999111'
      );
      const downloaded = hub.vault.downloadDocument(mom, vaultDoc.id);
      expect(downloaded.content.toString('utf8')).toBe('VAULT_SECRET_PAYLOAD_7788');

      // 6. Nightly scheduled backup via Phase 3 AutomationEngine.tick() + retention pruning
      const localTwoAm = new Date(2026, 10, 29, 2, 0, 5);
      nowMs = localTwoAm.getTime();
      const autoRuns = await hub.automationEngine.tick(localTwoAm);
      expect(autoRuns.some((r) => r.status === 'succeeded' && r.triggeredBy === 'cron')).toBe(true);

      // Create two more backups -> retentionCount = 2 must prune oldest backups leaving exactly 2!
      nowMs += 60_000;
      await hub.backupManager.createBackup(mom, { passphrase, now: new Date(nowMs) });
      nowMs += 60_000;
      const latestBackup = await hub.backupManager.createBackup(mom, {
        passphrase,
        now: new Date(nowMs),
      });
      expect(latestBackup.deletedBackups.length).toBeGreaterThanOrEqual(1);

      const statusRes = await fetch(`${addr.url}/api/backup/status`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        lastBackupStatus: string;
        archives: Array<{ filename: string }>;
      };
      expect(statusJson.lastBackupStatus).toBe('succeeded');
      expect(statusJson.archives).toHaveLength(2);
      expect(statusJson.archives[0]?.filename).toBe(latestBackup.filename);
    } finally {
      await hub.stop();
    }
  });
});
