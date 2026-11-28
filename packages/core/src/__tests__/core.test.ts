import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMBERS,
  type AccessContext,
  type InterBotEnvelope,
} from '@family-orca/shared';
import {
  AccessDeniedError,
  BotWorkspaceLoader,
  FamilyOrcaHub,
  HouseholdDatabase,
  PolicyRepository,
} from '../index.js';

const TEMPLATES_DIR = path.resolve(__dirname, '../../../../templates/bots');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('@family-orca/core — Zero-Leakage ACL, Handoffs, Needs You, Bot Loader & Hub', () => {
  it('seeds and loads all 5 starter bots (bot.yaml, SOUL.md, MEMORY.md) and persists updates', () => {
    const tmp = createTempDir('family-orca-bots-');
    const loader = new BotWorkspaceLoader({ botsDir: path.join(tmp, 'bots') });

    const seeded = loader.seedStarterBots(TEMPLATES_DIR);
    expect(seeded.sort()).toEqual([
      'home-chef',
      'home-ops',
      'household-cfo',
      'scheduler',
      'tutor',
    ]);

    const allBots = loader.loadAllBots();
    expect(allBots).toHaveLength(5);

    const cfo = loader.loadBot('household-cfo');
    expect(cfo.manifest.max_clearance).toEqual(['family:parents']);
    expect(cfo.manifest.allowed_members).toEqual(['parent']);
    expect(cfo.soulMd).toContain('Household CFO');
    expect(cfo.memoryMd).toContain('Dual-Parent Threshold');

    const tutor = loader.loadBot('tutor');
    expect(tutor.manifest.max_clearance).toEqual(['family:shared', 'kids:study']);
    expect(tutor.soulMd).toContain('Hints Only');

    // Persisting MEMORY.md updates cleanly without overwriting on re-seed
    loader.updateMemoryMd('tutor', '# Custom Memory\n- Practiced 8x7 = 56\n');
    expect(loader.seedStarterBots(TEMPLATES_DIR)).toEqual([]);
    expect(loader.loadBot('tutor').memoryMd).toContain('8x7 = 56');
  });

  it('enforces zero-leakage SQLite queries across Spaces (child/teen/parent/private)', () => {
    const tmp = createTempDir('family-orca-db-');
    const db = new HouseholdDatabase(path.join(tmp, 'household.db'));
    expect(db.journalMode.toLowerCase()).toBe('wal');

    const repo = new PolicyRepository(db);
    repo.seedDefaults();

    const loader = new BotWorkspaceLoader({ botsDir: path.join(tmp, 'bots') });
    loader.seedStarterBots(TEMPLATES_DIR);
    const bots = loader.getManifestMap();

    const mom = repo.getMember('mom')!;
    const dad = repo.getMember('dad')!;
    const maya = repo.getMember('maya')!;
    const leo = repo.getMember('leo')!;

    const cfo = bots.get('household-cfo')!;
    const scheduler = bots.get('scheduler')!;
    const tutor = bots.get('tutor')!;

    // Seed sensitive data in `family:parents` and shared data in `family:shared`
    const momParentsCtx: AccessContext = { member: mom, bot: cfo, activeSpace: 'family:parents' };
    const parentSecretMemory = repo.addMemoryEntry(momParentsCtx, {
      title: 'Brokerage Account Pin & Tax Filing',
      content: 'Confidential parents-only tax estimate: $14,200 refund.',
      tags: ['tax', 'confidential'],
    });
    const parentSecretItem = repo.createItem(momParentsCtx, {
      title: 'Review Mortgage Refinance Offer',
      summary: '5.1% 15-year quote from credit union.',
    });

    const momSharedCtx: AccessContext = { member: mom, bot: scheduler, activeSpace: 'family:shared' };
    repo.addMemoryEntry(momSharedCtx, {
      title: 'Soccer Jersey Color',
      content: 'Leo wears blue jersey on home games.',
    });
    const sharedItem = repo.createItem(momSharedCtx, {
      title: 'Pack soccer cleats',
      summary: 'Game at 9 AM Saturday.',
    });

    // 1. Child & Teen CANNOT access household-cfo or query `family:parents`
    const leoCfoCtx: AccessContext = { member: leo, bot: cfo, activeSpace: 'family:parents' };
    expect(() => repo.listMemoryEntries(leoCfoCtx)).toThrow(AccessDeniedError);
    expect(() => repo.searchMemoryEntries(leoCfoCtx, 'tax')).toThrow(AccessDeniedError);
    expect(() => repo.getItem(leoCfoCtx, parentSecretItem.id)).toThrow(AccessDeniedError);

    const mayaCfoCtx: AccessContext = { member: maya, bot: cfo, activeSpace: 'family:parents' };
    expect(() => repo.listItems(mayaCfoCtx)).toThrow(AccessDeniedError);

    // 2. Child querying `family:shared` via scheduler sees ONLY shared rows, NEVER parents rows
    const leoSharedCtx: AccessContext = { member: leo, bot: scheduler, activeSpace: 'family:shared' };
    const leoMemories = repo.listMemoryEntries(leoSharedCtx);
    expect(leoMemories.map((m) => m.id)).not.toContain(parentSecretMemory.id);
    expect(repo.searchMemoryEntries(leoSharedCtx, 'Confidential')).toEqual([]);
    expect(repo.getItem(leoSharedCtx, parentSecretItem.id)).toBeNull();
    expect(repo.getItem(leoSharedCtx, sharedItem.id)?.id).toBe(sharedItem.id);

    // 3. Even a PARENT chatting in `family:shared` gets ZERO leakage from `family:parents`
    expect(repo.searchMemoryEntries(momSharedCtx, 'Confidential')).toEqual([]);
    expect(repo.getItem(momSharedCtx, parentSecretItem.id)).toBeNull();

    // 4. Another parent (Dad) CANNOT access Mom's private space
    const dadOnMomPrivate: AccessContext = {
      member: dad,
      bot: { ...scheduler, max_clearance: ['family:shared', 'member:mom:private'] },
      activeSpace: 'member:mom:private',
    };
    expect(() => repo.listMemoryEntries(dadOnMomPrivate)).toThrow(AccessDeniedError);

    // 5. Child in `kids:study` with tutor works cleanly and stays isolated
    const leoStudyCtx: AccessContext = { member: leo, bot: tutor, activeSpace: 'kids:study' };
    const studyMem = repo.addMemoryEntry(leoStudyCtx, {
      title: 'Fractions practice',
      content: '1/2 is equivalent to 2/4.',
    });
    expect(repo.listMemoryEntries(leoStudyCtx).map((m) => m.id)).toEqual([studyMem.id]);

    // 6. Denied attempts are captured in parent-only audit log
    expect(() => repo.listAuditLogs(leo)).toThrow(AccessDeniedError);
    const auditLogs = repo.listAuditLogs(mom);
    expect(auditLogs.some((e) => e.actorMemberId === 'leo' && e.outcome === 'denied')).toBe(true);

    db.close();
  });

  it('denies on_behalf_of inter-bot handoff when child triggers home-chef -> household-cfo', () => {
    const db = new HouseholdDatabase(':memory:');
    const repo = new PolicyRepository(db);
    repo.seedDefaults();

    const tmp = createTempDir('family-orca-handoff-');
    const loader = new BotWorkspaceLoader({ botsDir: path.join(tmp, 'bots') });
    loader.seedStarterBots(TEMPLATES_DIR);
    const bots = loader.getManifestMap();

    const homeChef = bots.get('home-chef')!;
    const cfo = bots.get('household-cfo')!;
    const leo = DEFAULT_MEMBERS.find((m) => m.id === 'leo')!;
    const mom = DEFAULT_MEMBERS.find((m) => m.id === 'mom')!;

    const childChain: InterBotEnvelope = {
      id: 'handoff-child-1',
      fromBotId: 'home-chef',
      toBotId: 'household-cfo',
      on_behalf_of: leo.id,
      activeSpace: 'family:parents',
      depth: 1,
      intent: 'Ask CFO for parents credit card balance',
      payload: {},
      createdAt: new Date().toISOString(),
    };

    const denied = repo.attemptInterBotHandoff(childChain, homeChef, cfo, leo);
    expect(denied.allowed).toBe(false);
    expect(denied.effectiveSpaces).toEqual([]);

    const parentChain: InterBotEnvelope = {
      ...childChain,
      id: 'handoff-parent-1',
      on_behalf_of: mom.id,
      intent: 'Check monthly grocery budget remaining',
    };

    const allowed = repo.attemptInterBotHandoff(parentChain, homeChef, cfo, mom);
    expect(allowed.allowed).toBe(true);
    expect(allowed.effectiveSpaces).toEqual(['family:parents']);

    const logs = repo.listAuditLogs(mom);
    expect(logs.some((l) => l.action === 'handoff:home-chef->household-cfo' && l.outcome === 'denied')).toBe(true);
    expect(logs.some((l) => l.action === 'handoff:home-chef->household-cfo' && l.outcome === 'allowed')).toBe(true);

    db.close();
  });

  it('creates and resolves targeted Needs You items (Tier 2 parents:either & Tier 3 parents:both + PIN)', () => {
    const db = new HouseholdDatabase(':memory:');
    const repo = new PolicyRepository(db);
    repo.seedDefaults();

    const tmp = createTempDir('family-orca-items-');
    const loader = new BotWorkspaceLoader({ botsDir: path.join(tmp, 'bots') });
    loader.seedStarterBots(TEMPLATES_DIR);
    const bots = loader.getManifestMap();

    const mom = repo.getMember('mom')!;
    const dad = repo.getMember('dad')!;
    const leo = repo.getMember('leo')!;
    const homeChef = bots.get('home-chef')!;
    const cfo = bots.get('household-cfo')!;

    // Tier 2: parents:either in family:shared
    const t2Item = repo.createItem(
      { member: mom, bot: homeChef, activeSpace: 'family:shared' },
      {
        title: 'Order Groceries ($120)',
        needsYou: {
          id: 'ask-t2',
          question: 'Place grocery order?',
          target: 'parents:either',
          riskTier: 2,
          options: [
            { id: 'yes', label: 'Approve', style: 'primary' },
            { id: 'no', label: 'Cancel', style: 'danger' },
          ],
          approvals: [],
        },
      }
    );
    expect(t2Item.status).toBe('needs_you');

    // Child cannot approve parents:either
    expect(() =>
      repo.resolveNeedsYouAsk(
        { member: leo, bot: homeChef, activeSpace: 'family:shared' },
        t2Item.id,
        'yes'
      )
    ).toThrow(AccessDeniedError);

    // Dad approves -> immediately transitions to done
    const resolvedT2 = repo.resolveNeedsYouAsk(
      { member: dad, bot: homeChef, activeSpace: 'family:shared' },
      t2Item.id,
      'yes'
    );
    expect(resolvedT2.status).toBe('done');
    expect(resolvedT2.needsYou?.selectedOptionId).toBe('yes');

    // Tier 3: parents:both + PIN in family:parents
    const t3Item = repo.createItem(
      { member: mom, bot: cfo, activeSpace: 'family:parents' },
      {
        title: 'Camp Deposit ($650)',
        needsYou: {
          id: 'ask-t3',
          question: 'Authorize $650 deposit?',
          target: 'parents:both',
          riskTier: 3,
          options: [
            { id: 'authorize', label: 'Authorize', style: 'primary' },
            { id: 'decline', label: 'Decline', style: 'danger' },
          ],
          approvals: [],
        },
      }
    );

    // Without PIN -> denied
    expect(() =>
      repo.resolveNeedsYouAsk(
        { member: mom, bot: cfo, activeSpace: 'family:parents' },
        t3Item.id,
        'authorize',
        { verifiedWithPin: false }
      )
    ).toThrow(AccessDeniedError);

    // Mom approves with PIN -> still needs_you waiting for Dad
    const afterMom = repo.resolveNeedsYouAsk(
      { member: mom, bot: cfo, activeSpace: 'family:parents' },
      t3Item.id,
      'authorize',
      { verifiedWithPin: true }
    );
    expect(afterMom.status).toBe('needs_you');
    expect(afterMom.needsYou?.approvals).toHaveLength(1);

    // Dad approves with PIN -> resolved!
    const afterDad = repo.resolveNeedsYouAsk(
      { member: dad, bot: cfo, activeSpace: 'family:parents' },
      t3Item.id,
      'authorize',
      { verifiedWithPin: true }
    );
    expect(afterDad.status).toBe('done');
    expect(afterDad.needsYou?.approvals).toHaveLength(2);

    db.close();
  });

  it('starts the embedded HTTP Hub server and enforces space ACLs over HTTP', async () => {
    const tmp = createTempDir('family-orca-hub-');
    const hub = new FamilyOrcaHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
    });

    const addr = await hub.start();
    try {
      const healthRes = await fetch(`${addr.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { status: string; bindMode: string };
      expect(health.status).toBe('ok');
      expect(health.bindMode).toBe('local-only');

      // Child requesting bots list does NOT see household-cfo
      const childBotsRes = await fetch(`${addr.url}/api/bots`, {
        headers: { 'x-member-id': 'leo' },
      });
      const childBots = (await childBotsRes.json()) as {
        bots: Array<{ manifest: { id: string } }>;
      };
      expect(childBots.bots.map((b) => b.manifest.id)).not.toContain('household-cfo');

      // Child directly requesting household-cfo workspace receives 403
      const childCfoRes = await fetch(`${addr.url}/api/bots/household-cfo`, {
        headers: { 'x-member-id': 'leo' },
      });
      expect(childCfoRes.status).toBe(403);

      // Child requesting family:parents memories receives 403
      const childParentsMemRes = await fetch(`${addr.url}/api/memory`, {
        headers: {
          'x-member-id': 'leo',
          'x-bot-id': 'household-cfo',
          'x-space-id': 'family:parents',
        },
      });
      expect(childParentsMemRes.status).toBe(403);

      // Parent requesting family:parents items succeeds
      const momParentsItemsRes = await fetch(`${addr.url}/api/items`, {
        headers: {
          'x-member-id': 'mom',
          'x-bot-id': 'household-cfo',
          'x-space-id': 'family:parents',
        },
      });
      expect(momParentsItemsRes.status).toBe(200);
      const momItems = (await momParentsItemsRes.json()) as {
        items: Array<{ title: string }>;
      };
      expect(momItems.items.length).toBeGreaterThan(0);
    } finally {
      await hub.stop();
    }
  });
});
