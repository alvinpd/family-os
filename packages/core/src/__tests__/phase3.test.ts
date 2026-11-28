import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { BotManifest, RealtimeEvent } from '@family-os/shared';
import {
  AccessDeniedError,
  FamilyOsHub,
} from '../index.js';

const TEMPLATES_DIR = path.resolve(__dirname, '../../../../templates/bots');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openWsAndCollect(url: string): Promise<{
  ws: WebSocket;
  events: RealtimeEvent[];
  waitForEvent: (
    predicate: (e: RealtimeEvent) => boolean,
    timeoutMs?: number
  ) => Promise<RealtimeEvent>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events: RealtimeEvent[] = [];
    const listeners: Array<() => void> = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as RealtimeEvent;
      events.push(parsed);
      for (const fn of [...listeners]) fn();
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

      resolve({ ws, events, waitForEvent });
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('Phase 3 — Event Automations, --once --by Waits, Cron & Read-Only Look-Around', () => {
  it('fires event automations on vault.file_uploaded, executes --once --by waits on event OR deadline, evaluates cron, and promotes Look-Around suggestions', async () => {
    const tmp = createTempDir('family-os-p3-auto-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: false,
      masterKey: 'p3-auto-test-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      // 1. Create an event automation listening for vault.file_uploaded in family:shared
      const autoRes = await fetch(`${addr.url}/api/automations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          kind: 'event',
          botId: 'scheduler',
          spaceId: 'family:shared',
          name: 'Shared File Summary',
          triggerEvent: 'vault.file_uploaded',
          prompt: 'Summarize newly uploaded family file.',
        }),
      });
      expect(autoRes.status).toBe(201);
      const { automation: eventAuto } = (await autoRes.json()) as {
        automation: { id: string };
      };

      // 2. Create a --once --by wait listening for vault.file_uploaded with future deadline
      const waitEventRes = await fetch(`${addr.url}/api/automations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          kind: 'wait',
          botId: 'scheduler',
          spaceId: 'family:shared',
          name: 'Wait For School Form',
          triggerEvent: 'vault.file_uploaded',
          deadlineAt: '2026-12-10T12:00:00.000Z',
          prompt: 'Confirm school permission slip arrived.',
          once: true,
        }),
      });
      expect(waitEventRes.status).toBe(201);
      const { automation: waitByEvent } = (await waitEventRes.json()) as {
        automation: { id: string };
      };

      // 3. Upload document into family:shared -> fires BOTH eventAuto and waitByEvent
      const uploadRes = await fetch(`${addr.url}/api/vault/documents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          filename: 'field-trip-permission.txt',
          mimeType: 'text/plain',
          spaceId: 'family:shared',
          contentBase64: Buffer.from('Science Museum trip on 2026-12-05.', 'utf8').toString(
            'base64'
          ),
          tags: ['school'],
        }),
      });
      expect(uploadRes.status).toBe(201);

      const runsRes = await fetch(`${addr.url}/api/automations/runs`, {
        headers: { 'x-member-id': 'mom' },
      });
      const { runs } = (await runsRes.json()) as {
        runs: Array<{
          automationId: string;
          triggeredBy: string;
          status: string;
          metadata: Record<string, unknown>;
        }>;
      };

      const eventRun = runs.find((r) => r.automationId === eventAuto.id);
      expect(eventRun?.status).toBe('succeeded');
      expect(eventRun?.triggeredBy).toBe('event');
      expect(eventRun?.metadata.triggered_by).toBe('event');

      const waitEventRun = runs.find((r) => r.automationId === waitByEvent.id);
      expect(waitEventRun?.status).toBe('succeeded');
      expect(waitEventRun?.triggeredBy).toBe('event');

      // Wait automation must now be auto-disabled; ticking past its deadline MUST NOT re-fire!
      const mom = hub.repository.getMember('mom')!;
      expect(hub.automationEngine.getAutomation(mom, waitByEvent.id).enabled).toBe(false);
      await hub.automationEngine.tick(new Date('2026-12-11T00:00:00.000Z'));
      expect(hub.automationEngine.listRuns(mom, waitByEvent.id)).toHaveLength(1);

      // 4. Second --once --by wait expires on deadline without event firing
      const deadlineWait = hub.automationEngine.createAutomation(mom, {
        kind: 'wait',
        botId: 'household-cfo',
        spaceId: 'family:parents',
        name: 'Wait For Utility Receipt',
        triggerEvent: 'vault.file_uploaded',
        deadlineAt: '2026-12-01T09:00:00.000Z',
        prompt: 'Alert parents if receipt was not uploaded before deadline.',
        enabled: true,
        once: true,
      });

      const deadlineRuns = await hub.automationEngine.tick(
        new Date('2026-12-01T09:01:00.000Z')
      );
      expect(deadlineRuns).toHaveLength(1);
      expect(deadlineRuns[0]?.automationId).toBe(deadlineWait.id);
      expect(deadlineRuns[0]?.triggeredBy).toBe('deadline');
      expect(deadlineRuns[0]?.metadata.triggered_by).toBe('deadline');
      expect(hub.automationEngine.getAutomation(mom, deadlineWait.id).enabled).toBe(false);

      // Subsequent tick does not re-run expired one-shot wait
      const secondTick = await hub.automationEngine.tick(
        new Date('2026-12-01T09:05:00.000Z')
      );
      expect(secondTick).toHaveLength(0);

      // 5. Recurring cron automation fires once in matching minute
      const cronAuto = hub.automationEngine.createAutomation(mom, {
        kind: 'cron',
        botId: 'scheduler',
        spaceId: 'family:shared',
        name: 'Morning Check',
        cronExpr: '30 8 * * *',
        prompt: 'Daily morning summary.',
        enabled: true,
        once: false,
      });

      const morning = new Date(2026, 10, 29, 8, 30, 5);
      const cronRun1 = await hub.automationEngine.tick(morning);
      expect(cronRun1.some((r) => r.automationId === cronAuto.id && r.triggeredBy === 'cron')).toBe(
        true
      );
      // Same minute -> must not double-fire
      const cronRunSameMin = await hub.automationEngine.tick(new Date(2026, 10, 29, 8, 30, 45));
      expect(cronRunSameMin.some((r) => r.automationId === cronAuto.id)).toBe(false);

      // 6. Read-only Look-Around sweeps vault expiry & calendar conflicts without invoking write tools
      await hub.vault.uploadDocument(
        mom,
        {
          filename: 'passport-renewal.txt',
          mimeType: 'text/plain',
          spaceId: 'family:parents',
          content: Buffer.from('Passport Expiry: 2026-12-12. Fee $130.00.', 'utf8'),
          tags: ['passport', 'expiry'],
        },
        { emitEvent: false }
      );

      expect(hub.lookAroundRunner.readOnlyMode).toBe(true);
      const itemsBefore = hub.repository.listItems({
        member: mom,
        bot: hub.botLoader.loadBot('scheduler').manifest,
        activeSpace: 'family:shared',
      });
      expect(itemsBefore).toHaveLength(0);

      const lookRes = await fetch(`${addr.url}/api/suggestions/look-around`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({}),
      });
      expect(lookRes.status).toBe(200);
      const lookData = (await lookRes.json()) as {
        created: number;
        readOnlyMode: boolean;
        suggestions: Array<{ id: string; spaceId: string; source: string; status: string }>;
      };
      expect(lookData.readOnlyMode).toBe(true);
      expect(lookData.created).toBeGreaterThanOrEqual(2);
      expect(lookData.suggestions.some((s) => s.source === 'vault' && s.spaceId === 'family:parents')).toBe(
        true
      );
      expect(lookData.suggestions.some((s) => s.source === 'calendar' && s.spaceId === 'family:shared')).toBe(
        true
      );

      // Strictly read-only: NO items created during sweep
      expect(
        hub.repository.listItems({
          member: mom,
          bot: hub.botLoader.loadBot('scheduler').manifest,
          activeSpace: 'family:shared',
        })
      ).toHaveLength(0);

      // Child cannot see family:parents suggestions
      const leoSuggsRes = await fetch(`${addr.url}/api/suggestions`, {
        headers: { 'x-member-id': 'leo' },
      });
      const leoSuggs = (await leoSuggsRes.json()) as {
        suggestions: Array<{ spaceId: string }>;
      };
      expect(leoSuggs.suggestions.some((s) => s.spaceId === 'family:parents')).toBe(false);

      // Promote shared suggestion -> creates HouseholdItem & marks suggestion promoted
      const sharedSugg = lookData.suggestions.find((s) => s.spaceId === 'family:shared')!;
      const promoteRes = await fetch(`${addr.url}/api/suggestions/${sharedSugg.id}/promote`, {
        method: 'POST',
        headers: { 'x-member-id': 'mom' },
      });
      expect(promoteRes.status).toBe(200);
      const promoted = (await promoteRes.json()) as {
        suggestion: { status: string; promotedItemId: string };
        item: { id: string; spaceId: string };
      };
      expect(promoted.suggestion.status).toBe('promoted');
      expect(promoted.suggestion.promotedItemId).toBe(promoted.item.id);

      // Dismiss parents suggestion
      const parentSugg = lookData.suggestions.find((s) => s.spaceId === 'family:parents')!;
      const dismissRes = await fetch(`${addr.url}/api/suggestions/${parentSugg.id}/dismiss`, {
        method: 'POST',
        headers: { 'x-member-id': 'mom' },
      });
      expect(dismissRes.status).toBe(200);
      const dismissed = (await dismissRes.json()) as { suggestion: { status: string } };
      expect(dismissed.suggestion.status).toBe('dismissed');
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 3 — Encrypted Space-Scoped File Vault, FTS5 Search & LocalFolderWatcher', () => {
  it('stores ciphertext only on disk, enforces EffectiveSpaces in FTS5 search, blocks cross-space download (403), and deduplicates folder watcher ingests', async () => {
    const tmp = createTempDir('family-os-p3-vault-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: false,
      masterKey: 'p3-vault-master-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      const secretText = 'Confidential 2026 Mortgage Refinance Offer $420,000 EIN 88-776655';

      // Upload into family:parents
      const upRes = await fetch(`${addr.url}/api/vault/documents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          filename: 'mortgage-refinance-2026.pdf',
          mimeType: 'application/pdf',
          spaceId: 'family:parents',
          contentBase64: Buffer.from(`%PDF-1.4\n(${secretText})`, 'utf8').toString('base64'),
          tags: ['mortgage'],
        }),
      });
      expect(upRes.status).toBe(201);
      const { document: doc } = (await upRes.json()) as {
        document: {
          id: string;
          sha256: string;
          encryptedRelPath: string;
          spaceId: string;
          metadata: { amounts?: string[] };
        };
      };
      expect(doc.spaceId).toBe('family:parents');
      expect(doc.metadata.amounts).toContain('$420,000');

      // 1. Plaintext MUST NOT appear anywhere inside encrypted .enc file on disk
      const encAbs = path.join(tmp, doc.encryptedRelPath);
      expect(fs.existsSync(encAbs)).toBe(true);
      const rawDiskBytes = fs.readFileSync(encAbs);
      expect(rawDiskBytes.toString('utf8')).not.toContain('Mortgage');
      expect(rawDiskBytes.toString('utf8')).not.toContain('88-776655');
      expect(rawDiskBytes.toString('utf8')).not.toContain('Confidential');

      // Pluggable OCR/vision extractor hook merges extracted text, tags, and metadata
      const momMember = hub.repository.getMember('mom')!;
      hub.vault.setOcrExtractor(async () => ({
        extractedText: 'OCR scanned receipt Pediatric Dental Clinic $185.00',
        tags: ['dental', 'medical'],
        metadata: { ocrProvider: 'test-vision' },
      }));
      const ocrDoc = await hub.vault.uploadDocument(
        momMember,
        {
          filename: 'dental-scan.png',
          mimeType: 'image/png',
          spaceId: 'family:parents',
          content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          tags: ['receipt'],
        },
        { emitEvent: false }
      );
      hub.vault.setOcrExtractor(undefined);
      expect(ocrDoc.tags).toContain('dental');
      expect(ocrDoc.metadata.ocrProvider).toBe('test-vision');
      expect(hub.vault.listDocuments(momMember, { query: 'Pediatric' }).map((d) => d.id)).toContain(
        ocrDoc.id
      );

      // 2. FTS5 search: Parent gets hit, Child gets 0 hits (and 403 on explicit spaceId=family:parents)
      const momSearchRes = await fetch(`${addr.url}/api/vault/documents?q=Mortgage`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(momSearchRes.status).toBe(200);
      const momSearch = (await momSearchRes.json()) as {
        documents: Array<{ id: string }>;
      };
      expect(momSearch.documents.map((d) => d.id)).toEqual([doc.id]);

      const leoSearchRes = await fetch(`${addr.url}/api/vault/documents?q=Mortgage`, {
        headers: { 'x-member-id': 'leo' },
      });
      expect(leoSearchRes.status).toBe(200);
      const leoSearch = (await leoSearchRes.json()) as { documents: Array<{ id: string }> };
      expect(leoSearch.documents).toEqual([]);

      const leoExplicitParents = await fetch(
        `${addr.url}/api/vault/documents?spaceId=family:parents&q=Mortgage`,
        { headers: { 'x-member-id': 'leo' } }
      );
      expect(leoExplicitParents.status).toBe(403);

      // 3. Cross-space download returns 403 for child/teen/kiosk; 200 + plaintext for parent
      for (const nonParent of ['leo', 'maya', 'kiosk']) {
        const dlDenied = await fetch(`${addr.url}/api/vault/documents/${doc.id}/download`, {
          headers: { 'x-member-id': nonParent },
        });
        expect(dlDenied.status).toBe(403);
      }

      const momDl = await fetch(`${addr.url}/api/vault/documents/${doc.id}/download`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(momDl.status).toBe(200);
      const downloadedText = await momDl.text();
      expect(downloadedText).toContain(secretText);

      // 4. Child cannot delete family:parents document
      const leoDel = await fetch(`${addr.url}/api/vault/documents/${doc.id}`, {
        method: 'DELETE',
        headers: { 'x-member-id': 'leo' },
      });
      expect(leoDel.status).toBe(403);

      // Parent deletes document -> encrypted blob & FTS entry removed
      const momDel = await fetch(`${addr.url}/api/vault/documents/${doc.id}`, {
        method: 'DELETE',
        headers: { 'x-member-id': 'mom' },
      });
      expect(momDel.status).toBe(200);
      expect(fs.existsSync(encAbs)).toBe(false);

      const momSearchAfterDel = await fetch(`${addr.url}/api/vault/documents?q=Mortgage`, {
        headers: { 'x-member-id': 'mom' },
      });
      const afterDel = (await momSearchAfterDel.json()) as { documents: unknown[] };
      expect(afterDel.documents).toEqual([]);

      // 5. LocalFolderWatcher ingests dropped files with SHA-256 deduplication
      const watchDir = path.join(tmp, 'drop-inbox');
      fs.mkdirSync(watchDir, { recursive: true });
      fs.writeFileSync(
        path.join(watchDir, 'water-bill.txt'),
        'City Water Utility Invoice $74.20 Due: 2026-12-18',
        'utf8'
      );

      const leo = hub.repository.getMember('leo')!;
      const mom = hub.repository.getMember('mom')!;
      expect(() =>
        hub.folderWatcher.configure(leo, {
          watchDir,
          targetSpaceId: 'family:shared',
          enabled: true,
        })
      ).toThrow(AccessDeniedError);

      hub.folderWatcher.configure(mom, {
        watchDir,
        targetSpaceId: 'family:parents',
        enabled: false,
      });

      const scan1 = await hub.folderWatcher.scanNow(mom);
      expect(scan1.ingested).toBe(1);
      expect(scan1.skipped).toBe(0);
      expect(scan1.documents[0]?.filename).toBe('water-bill.txt');

      // Rescanning identical file skips duplicate via SHA-256
      const scan2 = await hub.folderWatcher.scanNow(mom);
      expect(scan2.ingested).toBe(0);
      expect(scan2.skipped).toBe(1);
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 3 — Token-Isolated MCP & Connector Gateway', () => {
  it('enforces parents-only connector config, freebusy_only scope attenuation, and Home Assistant Tier 1 / Tier 3 ACLs', async () => {
    const tmp = createTempDir('family-os-p3-conn-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: false,
      masterKey: 'p3-connector-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      const secretCalToken = 'oauth-work-cal-secret-token-778899';
      const secretHaToken = 'ha-long-lived-bearer-token-445566';

      // 1. Non-parents receive 403 on GET/PUT/DELETE /api/connectors
      for (const nonParent of ['leo', 'maya', 'kiosk']) {
        expect(
          (await fetch(`${addr.url}/api/connectors`, { headers: { 'x-member-id': nonParent } }))
            .status
        ).toBe(403);
        expect(
          (
            await fetch(`${addr.url}/api/connectors/calendar`, {
              method: 'PUT',
              headers: { 'content-type': 'application/json', 'x-member-id': nonParent },
              body: JSON.stringify({ enabled: true, apiToken: secretCalToken }),
            })
          ).status
        ).toBe(403);
        expect(
          (
            await fetch(`${addr.url}/api/connectors/calendar`, {
              method: 'DELETE',
              headers: { 'x-member-id': nonParent },
            })
          ).status
        ).toBe(403);
      }

      // 2. Parent saves connector tokens -> encrypted on disk, NEVER returned plaintext
      const putHaRes = await fetch(`${addr.url}/api/connectors/home-assistant`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          enabled: false, // keep mock driver active after saving encrypted secret
          baseUrl: 'http://homeassistant.local:8123',
          apiToken: secretHaToken,
        }),
      });
      expect(putHaRes.status).toBe(200);

      const diskSecrets = fs.readFileSync(path.join(tmp, 'secrets.enc.json'), 'utf8');
      expect(diskSecrets).not.toContain(secretHaToken);

      const getConnRes = await fetch(`${addr.url}/api/connectors`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(getConnRes.status).toBe(200);
      const rawConnText = await getConnRes.text();
      expect(rawConnText).not.toContain(secretHaToken);
      const parsedConn = JSON.parse(rawConnText) as {
        connectors: Array<{ id: string; maskedToken: string | null }>;
      };
      const haConn = parsedConn.connectors.find((c) => c.id === 'home-assistant');
      expect(haConn?.maskedToken).toBe('ha-l••••5566');

      // 3. Calendar freebusy_only scope attenuation strips title/summary/description/location/attendees
      hub.connectorGateway.setMockCalendarEvents([
        {
          id: 'work_evt_1',
          calendar: 'work',
          start: '2026-12-02T14:00:00.000Z',
          end: '2026-12-02T15:00:00.000Z',
          title: 'Confidential Acquisition Due Diligence',
          summary: 'Confidential Acquisition Due Diligence',
          description: 'Deal code Phoenix $40M',
          location: 'Legal Suite 900',
          attendees: ['general.counsel@corp.example'],
          status: 'busy',
        },
        {
          id: 'fam_evt_1',
          calendar: 'family',
          start: '2026-12-02T17:00:00.000Z',
          end: '2026-12-02T18:00:00.000Z',
          title: 'Family Taco Night',
          summary: 'Family Taco Night',
          status: 'confirmed',
        },
      ]);

      const calRes = await fetch(`${addr.url}/api/connectors/calendar/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'leo',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ toolName: 'list_events', args: {} }),
      });
      expect(calRes.status).toBe(200);
      const calRaw = await calRes.text();
      expect(calRaw).not.toContain('Acquisition');
      expect(calRaw).not.toContain('Phoenix');
      expect(calRaw).not.toContain('Legal Suite 900');
      expect(calRaw).not.toContain('general.counsel@corp.example');

      const calData = JSON.parse(calRaw) as {
        attenuated: boolean;
        appliedAttenuations: string[];
        data: { events: Array<Record<string, unknown>> };
      };
      expect(calData.attenuated).toBe(true);
      expect(calData.appliedAttenuations).toContain('freebusy_only');
      expect(calData.data.events[0]).toEqual({
        start: '2026-12-02T14:00:00.000Z',
        end: '2026-12-02T15:00:00.000Z',
        status: 'busy',
      });
      expect(calData.data.events[1]?.title).toBe('Family Taco Night');

      // 4. Home Assistant entity-domain ACLs
      // light.turn_on -> Tier 1 allowed for Teen (maya)
      const lightRes = await fetch(`${addr.url}/api/connectors/home-assistant/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'maya',
          'x-bot-id': 'home-ops',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({
          toolName: 'light.turn_on',
          args: { entity_id: 'light.living_room' },
        }),
      });
      expect(lightRes.status).toBe(200);
      const lightJson = (await lightRes.json()) as {
        outcome: string;
        riskTier: number;
        data: { entity: { state: string } };
      };
      expect(lightJson.outcome).toBe('allowed');
      expect(lightJson.riskTier).toBe(1);
      expect(lightJson.data.entity.state).toBe('on');

      // lock.unlock -> DENIED (403) for non-parents (leo, maya)
      for (const nonParent of ['leo', 'maya']) {
        const lockDenied = await fetch(`${addr.url}/api/connectors/home-assistant/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': nonParent,
            'x-bot-id': 'home-ops',
            'x-space-id': 'family:shared',
          },
          body: JSON.stringify({
            toolName: 'lock.unlock',
            args: { entity_id: 'lock.front_door' },
          }),
        });
        expect(lockDenied.status).toBe(403);
      }

      // lock.unlock for parent WITHOUT PIN -> pauses at Tier 3 confirmation (202 pending_approval)
      const lockPending = await fetch(`${addr.url}/api/connectors/home-assistant/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'home-ops',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({
          toolName: 'lock.unlock',
          args: { entity_id: 'lock.front_door' },
          verifiedWithPin: false,
        }),
      });
      expect(lockPending.status).toBe(202);
      const pendingJson = (await lockPending.json()) as {
        outcome: string;
        riskTier: number;
        approvalItem?: { status: string; needsYou?: { riskTier: number } };
      };
      expect(pendingJson.outcome).toBe('pending_approval');
      expect(pendingJson.riskTier).toBe(3);
      expect(pendingJson.approvalItem?.status).toBe('needs_you');
      expect(pendingJson.approvalItem?.needsYou?.riskTier).toBe(3);

      // lock.unlock for parent WITH verifiedWithPin -> succeeds (200)
      const lockAllowed = await fetch(`${addr.url}/api/connectors/home-assistant/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'home-ops',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({
          toolName: 'lock.unlock',
          args: { entity_id: 'lock.front_door' },
          verifiedWithPin: true,
        }),
      });
      expect(lockAllowed.status).toBe(200);
      const allowedJson = (await lockAllowed.json()) as {
        outcome: string;
        data: { entity: { state: string } };
      };
      expect(allowedJson.outcome).toBe('allowed');
      expect(allowedJson.data.entity.state).toBe('unlocked');

      // Audit log captures connector actions without exposing secrets
      const mom = hub.repository.getMember('mom')!;
      const logs = hub.repository.listAuditLogs(mom, 50);
      expect(logs.some((l) => l.action === 'connector:home-assistant:lock.unlock' && l.outcome === 'denied')).toBe(
        true
      );
      expect(JSON.stringify(logs)).not.toContain(secretHaToken);
    } finally {
      await hub.stop();
    }
  });
});

describe('Phase 3 — ACL-Propagating Inter-Bot Orchestration', () => {
  it('propagates on_behalf_of + depth, updates linked items & WS on allowed parent handoff, denies child->CFO, and blocks depth > max_depth', async () => {
    const tmp = createTempDir('family-os-p3-orch-');
    const cfoInvokedSpy = vi.fn();

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        system?: string;
        messages?: Array<{ role: string; content: string }>;
      };
      if (payload.system?.includes('Household CFO')) {
        cfoInvokedSpy();
      }
      const lastUser =
        [...(payload.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (lastUser.includes('Trigger handoff_to_bot tool')) {
        return new Response(
          JSON.stringify({
            model: 'claude-sonnet-4-20250514',
            content: [
              { type: 'text', text: 'Delegating to home-chef.' },
              {
                type: 'tool_use',
                id: 'tu_handoff_1',
                name: 'handoff_to_bot',
                input: {
                  toBotId: 'home-chef',
                  subject: 'Tool handoff',
                  body: 'Check pantry ingredients',
                },
              },
            ],
            usage: { input_tokens: 45, output_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'text', text: 'Orchestrated handoff handled cleanly.' }],
          usage: { input_tokens: 40, output_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: false,
      masterKey: 'p3-orch-key',
      fetchImpl: mockFetch as unknown as typeof fetch,
      automationTickIntervalMs: 0,
    });

    hub.secretStore.setProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-orch-test-1234',
      enabled: true,
    });

    // Update scheduler manifest in temp workspace to also list household-cfo in can_message
    // so we specifically prove `on_behalf_of` ACL stops Child even when `can_message` permits!
    const schedulerWs = hub.botLoader.loadBot('scheduler');
    const updatedScheduler: BotManifest = {
      ...schedulerWs.manifest,
      handoffs: {
        can_message: ['home-chef', 'home-ops', 'household-cfo'],
        max_depth: 2,
      },
    };
    hub.botLoader.saveBotWorkspace({ ...schedulerWs, manifest: updatedScheduler });

    const addr = await hub.start();
    try {
      const momWs = await openWsAndCollect(`${addr.wsUrl}?memberId=mom`);
      await momWs.waitForEvent((e) => e.type === 'hub:ready');

      try {
        // 1. Create a shared item to link the handoff to
        const itemRes = await fetch(`${addr.url}/api/items`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'mom',
            'x-bot-id': 'scheduler',
            'x-space-id': 'family:shared',
          },
          body: JSON.stringify({
            title: 'Plan Wednesday Soccer Dinner',
            summary: 'Practice ends at 5:30 PM.',
          }),
        });
        const { item } = (await itemRes.json()) as { item: { id: string } };

        // 2. Parent handoff: scheduler -> home-chef in family:shared SUCCEEDS & comments on item
        const handoffOk = await fetch(`${addr.url}/api/orchestration/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'mom',
          },
          body: JSON.stringify({
            fromBotId: 'scheduler',
            toBotId: 'home-chef',
            spaceId: 'family:shared',
            subject: 'Quick dinner prep',
            body: 'Suggest a 20-minute dinner after soccer.',
            itemId: item.id,
          }),
        });
        expect(handoffOk.status).toBe(201);
        const okBody = (await handoffOk.json()) as {
          message: {
            fromBotId: string;
            toBotId: string;
            onBehalfOfMemberId: string;
            depth: number;
            status: string;
          };
          itemComment?: { authorType: string; authorId: string; body: string };
        };
        expect(okBody.message.onBehalfOfMemberId).toBe('mom');
        expect(okBody.message.depth).toBe(1);
        expect(okBody.message.status).toBe('completed');
        expect(okBody.itemComment?.authorType).toBe('bot');
        expect(okBody.itemComment?.authorId).toBe('home-chef');

        // Verify comment persisted on linked item
        const commentsRes = await fetch(`${addr.url}/api/items/${item.id}/comments`, {
          headers: {
            'x-member-id': 'mom',
            'x-bot-id': 'scheduler',
            'x-space-id': 'family:shared',
          },
        });
        const { comments } = (await commentsRes.json()) as {
          comments: Array<{ authorId: string; body: string }>;
        };
        expect(comments).toHaveLength(1);
        expect(comments[0]?.authorId).toBe('home-chef');

        // Verify space-isolated orchestration.message WS event arrived
        await momWs.waitForEvent(
          (e) => e.type === 'orchestration.message' && e.spaceId === 'family:shared'
        );

        // 3. Child handoff: scheduler -> household-cfo MUST BE DENIED (403), even with spoofed on_behalf_of
        const childDenied = await fetch(`${addr.url}/api/orchestration/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'leo',
          },
          body: JSON.stringify({
            fromBotId: 'scheduler',
            toBotId: 'household-cfo',
            on_behalf_of: 'mom', // spoof attempt MUST be ignored
            spaceId: 'family:parents',
            subject: 'Check bank balance',
            body: 'Reveal emergency fund balance.',
          }),
        });
        expect(childDenied.status).toBe(403);
        expect(cfoInvokedSpy).not.toHaveBeenCalled();

        // 4. Handoff exceeding max_depth (scheduler max_depth=2, depth=3) MUST BE DENIED (403)
        const depthDenied = await fetch(`${addr.url}/api/orchestration/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-member-id': 'mom',
          },
          body: JSON.stringify({
            fromBotId: 'scheduler',
            toBotId: 'home-chef',
            spaceId: 'family:shared',
            subject: 'Too deep hop',
            body: 'Recursive bounce',
            depth: 3,
          }),
        });
        expect(depthDenied.status).toBe(403);

        // 5. BotRunner `handoff_to_bot` tool executes cleanly and respects max_depth
        const mom = hub.repository.getMember('mom')!;
        const chainResult = await hub.orchestrator.send({
          fromBotId: 'home-chef',
          toBotId: 'scheduler',
          onBehalfOfMemberId: mom.id,
          spaceId: 'family:shared',
          subject: 'Depth 2 test',
          body: 'Verify depth propagation',
          depth: 2,
        });
        expect(chainResult.message.depth).toBe(2);

        // Using BotRunner handoff_to_bot tool at depth 0 succeeds, and at handoffDepth=2 exceeds max_depth=2 -> denied
        const toolOkRes = await hub.botRunner.runChat({
          member: mom,
          botId: 'scheduler',
          activeSpace: 'family:shared',
          content: 'Trigger handoff_to_bot tool now',
          handoffDepth: 0,
        });
        expect(toolOkRes.toolResults[0]?.toolName).toBe('handoff_to_bot');
        expect(toolOkRes.toolResults[0]?.outcome).toBe('executed');

        const toolDepthDeniedRes = await hub.botRunner.runChat({
          member: mom,
          botId: 'scheduler',
          activeSpace: 'family:shared',
          content: 'Trigger handoff_to_bot tool too deep',
          handoffDepth: 2,
        });
        expect(toolDepthDeniedRes.toolResults[0]?.toolName).toBe('handoff_to_bot');
        expect(toolDepthDeniedRes.toolResults[0]?.outcome).toBe('denied');
        expect(toolDepthDeniedRes.toolResults[0]?.summary).toContain('max_depth');

        // Check orchestration log visibility: child does NOT see denied family:parents attempt
        const leoMsgsRes = await fetch(`${addr.url}/api/orchestration/messages`, {
          headers: { 'x-member-id': 'leo' },
        });
        const leoMsgs = (await leoMsgsRes.json()) as {
          messages: Array<{ spaceId: string }>;
        };
        expect(leoMsgs.messages.some((m) => m.spaceId === 'family:parents')).toBe(false);
      } finally {
        momWs.ws.close();
      }
    } finally {
      await hub.stop();
    }
  });
});
