import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { Artifact, RealtimeEvent } from '@family-os/shared';
import { FamilyOsHub, parseGroceryRestockIntent } from '../index.js';

const TEMPLATES_DIR = path.resolve(__dirname, '../../../../templates/bots');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAnthropicResponse(
  text: string,
  toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = []
): Response {
  const content: Array<Record<string, unknown>> = [];
  if (text) {
    content.push({ type: 'text', text });
  }
  for (const tu of toolUses) {
    content.push({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input });
  }
  return new Response(
    JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      content,
      usage: { input_tokens: 75, output_tokens: 35 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function openWsClient(url: string): Promise<{
  ws: WebSocket;
  events: RealtimeEvent[];
  waitForEvent: (predicate: (e: RealtimeEvent) => boolean, timeoutMs?: number) => Promise<RealtimeEvent>;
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

describe('Natural-Language Grocery Intent Parser', () => {
  it('extracts clean title-cased grocery items and ignores non-grocery or order phrases', () => {
    expect(parseGroceryRestockIntent('no more milk and coffee')).toEqual({
      matched: true,
      items: ['Milk', 'Coffee'],
      triggerPhrase: 'out_of_stock',
    });

    expect(parseGroceryRestockIntent("we're out of eggs and sourdough bread")).toEqual({
      matched: true,
      items: ['Eggs', 'Sourdough Bread'],
      triggerPhrase: 'out_of_stock',
    });

    expect(parseGroceryRestockIntent('need bread, butter and apples')).toEqual({
      matched: true,
      items: ['Bread', 'Butter', 'Apples'],
      triggerPhrase: 'need_restock',
    });

    expect(parseGroceryRestockIntent('add oat milk to grocery list')).toEqual({
      matched: true,
      items: ['Oat Milk'],
      triggerPhrase: 'explicit_add',
    });

    expect(parseGroceryRestockIntent('We need to schedule soccer').matched).toBe(false);
    expect(parseGroceryRestockIntent('I need help with fractions?').matched).toBe(false);
    expect(parseGroceryRestockIntent('Please order groceries for Thursday').matched).toBe(false);
    expect(parseGroceryRestockIntent('Remember to buy milk').matched).toBe(false);
  });
});

describe('Household Artifacts & Cross-Bot Grocery Handoff', () => {
  it('seeds starter artifacts, handles scheduler -> home-chef handoff for "no more milk and coffee", updates Kiosk, and supports 1-tap Tier 1 undo (mock + live LLM)', async () => {
    const tmp = createTempDir('family-os-artifacts-handoff-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'artifacts-handoff-test-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      // 1. Verify starter artifacts were seeded properly
      const momRes = await fetch(`${addr.url}/api/artifacts`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(momRes.status).toBe(200);
      const { artifacts: seeded } = (await momRes.json()) as { artifacts: Artifact[] };
      const grocery = seeded.find((a) => a.kind === 'grocery_list' && a.spaceId === 'family:shared');
      const mealPlan = seeded.find((a) => a.kind === 'meal_plan' && a.spaceId === 'family:shared');
      const bills = seeded.find((a) => a.kind === 'checklist' && a.spaceId === 'family:parents');

      expect(grocery?.title).toBe('Shared Grocery List');
      expect(grocery?.ownerBotId).toBe('home-chef');
      expect(grocery?.content.items?.map((i) => i.text)).toEqual([
        'Oat milk',
        'Honeycrisp apples',
        'Broccoli florets',
        'Sourdough bread',
      ]);
      expect(mealPlan?.title).toBe('Weekly Meal Plan');
      expect((mealPlan?.content.days ?? []).length).toBeGreaterThanOrEqual(5);
      expect(bills?.title).toBe('Monthly Bills Checklist');
      expect(bills?.ownerBotId).toBe('household-cfo');

      // 2. Post "no more milk and coffee" in Family Scheduler (offline/mock mode)
      const chatRes = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'no more milk and coffee' }),
      });
      expect(chatRes.status).toBe(201);
      const chatBody = (await chatRes.json()) as {
        botReply: { content: string };
        artifactUpdates: Array<{
          artifactId: string;
          title: string;
          kind: string;
          addedItems: string[];
        }>;
        undoableActions: Array<{ auditId: string; action: string; undone: boolean }>;
      };

      expect(chatBody.artifactUpdates).toHaveLength(1);
      expect(chatBody.artifactUpdates[0]?.artifactId).toBe(grocery!.id);
      expect(chatBody.artifactUpdates[0]?.title).toBe('Shared Grocery List');
      expect(chatBody.artifactUpdates[0]?.addedItems).toEqual(['Milk', 'Coffee']);
      expect(chatBody.botReply.content).toContain('home-chef');
      expect(chatBody.botReply.content).toContain('Shared Grocery List');

      // 3. Verify inter_bot_messages record persisted with on_behalf_of='mom'
      const interBotRows = hub.db.all<{
        from_bot_id: string;
        to_bot_id: string;
        on_behalf_of_member_id: string;
        space_id: string;
        status: string;
      }>('SELECT from_bot_id, to_bot_id, on_behalf_of_member_id, space_id, status FROM inter_bot_messages');
      expect(interBotRows).toHaveLength(1);
      expect(interBotRows[0]).toMatchObject({
        from_bot_id: 'scheduler',
        to_bot_id: 'home-chef',
        on_behalf_of_member_id: 'mom',
        space_id: 'family:shared',
        status: 'completed',
      });

      // 4. Verify live artifact and KioskManager groceryList both include Milk & Coffee
      const afterGroceryRes = await fetch(`${addr.url}/api/artifacts/${grocery!.id}`, {
        headers: { 'x-member-id': 'mom' },
      });
      const { artifact: updatedGrocery } = (await afterGroceryRes.json()) as { artifact: Artifact };
      expect(updatedGrocery.content.items?.map((i) => i.text)).toContain('Milk');
      expect(updatedGrocery.content.items?.map((i) => i.text)).toContain('Coffee');

      const kioskDashRes = await fetch(`${addr.url}/api/kiosk/dashboard`, {
        headers: { 'x-member-id': 'kiosk' },
      });
      expect(kioskDashRes.status).toBe(200);
      const kioskDash = (await kioskDashRes.json()) as {
        groceryList: Array<{ id: string; text: string }>;
      };
      const kioskTexts = kioskDash.groceryList.map((g) => g.text);
      expect(kioskTexts).toContain('Milk');
      expect(kioskTexts).toContain('Coffee');

      // 5. Execute 1-tap Tier 1 undo -> Milk and Coffee are rolled back from artifact & Kiosk
      const undoRef = chatBody.undoableActions.find((u) => u.action === 'artifacts:add_items');
      expect(undoRef).toBeDefined();
      const undoRes = await fetch(`${addr.url}/api/audit/${undoRef!.auditId}/undo`, {
        method: 'POST',
        headers: { 'x-member-id': 'mom' },
      });
      expect(undoRes.status).toBe(200);

      const afterUndoArt = (await (
        await fetch(`${addr.url}/api/artifacts/${grocery!.id}`, {
          headers: { 'x-member-id': 'mom' },
        })
      ).json()) as { artifact: Artifact };
      expect(afterUndoArt.artifact.content.items?.map((i) => i.text)).not.toContain('Milk');
      expect(afterUndoArt.artifact.content.items?.map((i) => i.text)).not.toContain('Coffee');

      const mom = hub.repository.getMember('mom')!;
      const kioskAfterUndo = await hub.kioskManager.getDashboard(mom);
      expect(kioskAfterUndo.groceryList.map((g) => g.text)).not.toContain('Milk');
      expect(kioskAfterUndo.groceryList.map((g) => g.text)).not.toContain('Coffee');
    } finally {
      await hub.stop();
    }

    // 6. Live LLM mode verification (both explicit tool-call response and plain-text safety-net)
    const tmpLive = createTempDir('family-os-artifacts-live-');
    let llmCallCount = 0;
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      llmCallCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        system?: string;
        tools?: Array<{ name: string }>;
      };
      const toolNames = (body.tools ?? []).map((t) => t.name);

      // Call 1 (scheduler explicit handoff)
      if (llmCallCount === 1) {
        expect(toolNames).toContain('handoff_to_bot');
        expect(body.system).toContain('Shared Grocery List');
        return makeAnthropicResponse('Handing off to Home Chef.', [
          {
            id: 'tu_handoff_live',
            name: 'handoff_to_bot',
            input: {
              toBotId: 'home-chef',
              subject: 'Restock grocery list',
              body: 'no more milk and coffee',
              spaceId: 'family:shared',
            },
          },
        ]);
      }
      // Call 2 (home-chef explicit add_list_items)
      if (llmCallCount === 2) {
        expect(toolNames).toContain('add_list_items');
        return makeAnthropicResponse('Added to grocery list.', [
          {
            id: 'tu_add_live',
            name: 'add_list_items',
            input: {
              kind: 'grocery_list',
              items: ['Milk', 'Coffee'],
            },
          },
        ]);
      }
      // Call 3 & 4: live LLM emits plain text without tool calls -> safety-net still executes handoff + add_list_items!
      return makeAnthropicResponse('Sure, I will note that for the kitchen.');
    });

    const liveHub = new FamilyOsHub({
      dataDir: tmpLive,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'artifacts-live-test-key',
      fetchImpl: mockFetch as unknown as typeof fetch,
      automationTickIntervalMs: 0,
    });
    liveHub.secretStore.setProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-live-artifacts-test',
      enabled: true,
    });

    const liveAddr = await liveHub.start();
    try {
      const liveToolRes = await fetch(`${liveAddr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'no more milk and coffee' }),
      });
      expect(liveToolRes.status).toBe(201);
      const liveToolBody = (await liveToolRes.json()) as {
        provider: string;
        artifactUpdates: Array<{ addedItems: string[] }>;
      };
      expect(liveToolBody.provider).toBe('anthropic');
      expect(liveToolBody.artifactUpdates[0]?.addedItems).toEqual(['Milk', 'Coffee']);

      // Plain-text LLM fallback test with a new item ("bananas")
      const fallbackRes = await fetch(`${liveAddr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: "we're out of bananas" }),
      });
      expect(fallbackRes.status).toBe(201);
      const fallbackBody = (await fallbackRes.json()) as {
        artifactUpdates: Array<{ addedItems: string[] }>;
      };
      expect(fallbackBody.artifactUpdates[0]?.addedItems).toEqual(['Bananas']);
    } finally {
      await liveHub.stop();
    }
  });

  it('adds Eggs and deduplicates existing Sourdough bread when posted to home-chef', async () => {
    const tmp = createTempDir('family-os-artifacts-dedup-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'artifacts-dedup-test-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      const chatRes = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'home-chef',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: "we're out of eggs and sourdough bread" }),
      });
      expect(chatRes.status).toBe(201);
      const chatBody = (await chatRes.json()) as {
        artifactUpdates: Array<{
          artifactId: string;
          addedItems: string[];
          dedupedItems?: string[];
        }>;
      };

      expect(chatBody.artifactUpdates).toHaveLength(1);
      expect(chatBody.artifactUpdates[0]?.addedItems).toEqual(['Eggs']);
      expect(chatBody.artifactUpdates[0]?.dedupedItems).toEqual(['Sourdough Bread']);

      const artRes = await fetch(`${addr.url}/api/artifacts/${chatBody.artifactUpdates[0]!.artifactId}`, {
        headers: { 'x-member-id': 'mom' },
      });
      const { artifact } = (await artRes.json()) as { artifact: Artifact };
      // 4 starter items + 1 new item (Eggs); Sourdough bread was NOT duplicated
      expect(artifact.content.items).toHaveLength(5);
      const sourdoughMatches = artifact.content.items!.filter(
        (i) => i.text.toLowerCase() === 'sourdough bread'
      );
      expect(sourdoughMatches).toHaveLength(1);
    } finally {
      await hub.stop();
    }
  });

  it('enforces Space-ACL zero-leakage across REST and live WebSocket for child (leo) and kiosk', async () => {
    const tmp = createTempDir('family-os-artifacts-acl-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'artifacts-acl-test-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      // Find shared grocery list and parents-only monthly bills checklist
      const momListRes = await fetch(`${addr.url}/api/artifacts`, {
        headers: { 'x-member-id': 'mom' },
      });
      const { artifacts: momArtifacts } = (await momListRes.json()) as { artifacts: Artifact[] };
      const sharedGrocery = momArtifacts.find(
        (a) => a.spaceId === 'family:shared' && a.kind === 'grocery_list'
      )!;
      const parentsBills = momArtifacts.find(
        (a) => a.spaceId === 'family:parents' && a.kind === 'checklist'
      )!;
      expect(sharedGrocery).toBeDefined();
      expect(parentsBills).toBeDefined();

      // Open live WebSockets for mom (parent) and leo (child)
      const momWs = await openWsClient(`${addr.wsUrl}?memberId=mom`);
      const leoWs = await openWsClient(`${addr.wsUrl}?memberId=leo`);

      try {
        // 1. Child (leo) cannot see parents artifacts in list or by spaceId or ID
        const leoListRes = await fetch(`${addr.url}/api/artifacts`, {
          headers: { 'x-member-id': 'leo' },
        });
        expect(leoListRes.status).toBe(200);
        const { artifacts: leoArtifacts } = (await leoListRes.json()) as { artifacts: Artifact[] };
        expect(leoArtifacts.some((a) => a.spaceId === 'family:parents')).toBe(false);
        expect(leoArtifacts.some((a) => a.id === sharedGrocery.id)).toBe(true);

        expect(
          (
            await fetch(`${addr.url}/api/artifacts?spaceId=family:parents`, {
              headers: { 'x-member-id': 'leo' },
            })
          ).status
        ).toBe(403);

        expect(
          (
            await fetch(`${addr.url}/api/artifacts/${parentsBills.id}`, {
              headers: { 'x-member-id': 'leo' },
            })
          ).status
        ).toBe(403);

        expect(
          (
            await fetch(`${addr.url}/api/artifacts/${parentsBills.id}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json', 'x-member-id': 'leo' },
              body: JSON.stringify({ title: 'Tampered' }),
            })
          ).status
        ).toBe(403);

        expect(
          (
            await fetch(`${addr.url}/api/artifacts/${parentsBills.id}/items`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-member-id': 'leo' },
              body: JSON.stringify({ items: ['Secret'] }),
            })
          ).status
        ).toBe(403);

        expect(
          (
            await fetch(`${addr.url}/api/artifacts/${parentsBills.id}`, {
              method: 'DELETE',
              headers: { 'x-member-id': 'leo' },
            })
          ).status
        ).toBe(403);

        // Kiosk cannot access family:parents or write to family:shared artifacts
        expect(
          (
            await fetch(`${addr.url}/api/artifacts/${parentsBills.id}`, {
              headers: { 'x-member-id': 'kiosk' },
            })
          ).status
        ).toBe(403);
        expect(
          (
            await fetch(`${addr.url}/api/artifacts/${sharedGrocery.id}/items`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-member-id': 'kiosk' },
              body: JSON.stringify({ items: ['Candy'] }),
            })
          ).status
        ).toBe(403);

        // 2. Child (leo) CAN read and add items to family:shared Shared Grocery List + receives WS event
        const leoAddRes = await fetch(`${addr.url}/api/artifacts/${sharedGrocery.id}/items`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-member-id': 'leo' },
          body: JSON.stringify({ items: ['Blueberries'] }),
        });
        expect(leoAddRes.status).toBe(201);

        const leoSharedEvt = await leoWs.waitForEvent(
          (e) => e.type === 'artifact.updated' && e.spaceId === 'family:shared'
        );
        expect(leoSharedEvt.spaceId).toBe('family:shared');

        // 3. Parent (mom) modifies family:parents Monthly Bills Checklist -> ONLY mom receives WS event!
        const momUpdateRes = await fetch(`${addr.url}/api/artifacts/${parentsBills.id}/items`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
          body: JSON.stringify({ items: ['Property Tax Escrow'] }),
        });
        expect(momUpdateRes.status).toBe(201);

        const momParentsEvt = await momWs.waitForEvent(
          (e) => e.type === 'artifact.updated' && e.spaceId === 'family:parents'
        );
        expect(momParentsEvt.spaceId).toBe('family:parents');

        // Wait briefly to guarantee leo never receives any family:parents event
        await new Promise((r) => setTimeout(r, 150));
        expect(leoWs.events.some((e) => e.spaceId === 'family:parents')).toBe(false);
        expect(
          leoWs.events.some(
            (e) => JSON.stringify(e).includes('Property Tax Escrow') || JSON.stringify(e).includes('Monthly Bills')
          )
        ).toBe(false);
      } finally {
        momWs.ws.close();
        leoWs.ws.close();
      }
    } finally {
      await hub.stop();
    }
  });

  it('supports full REST lifecycle (POST/GET/PATCH/DELETE artifacts, item edit/toggle/clear-checked, and Kiosk check-off sync)', async () => {
    const tmp = createTempDir('family-os-artifacts-rest-');
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'artifacts-rest-test-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      // 1. Create a private markdown note and a shared checklist
      const createNoteRes = await fetch(`${addr.url}/api/artifacts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          spaceId: 'member:mom:private',
          kind: 'note',
          title: 'Gift Ideas',
          markdown: '- Lego Star Wars set\n- Watercolor kit',
        }),
      });
      expect(createNoteRes.status).toBe(201);
      const { artifact: note } = (await createNoteRes.json()) as { artifact: Artifact };
      expect(note.spaceId).toBe('member:mom:private');
      expect(note.version).toBe(1);

      // Dad cannot read Mom's private artifact (403)
      expect(
        (
          await fetch(`${addr.url}/api/artifacts/${note.id}`, {
            headers: { 'x-member-id': 'dad' },
          })
        ).status
      ).toBe(403);

      // Patch note title & markdown
      const patchNoteRes = await fetch(`${addr.url}/api/artifacts/${note.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          title: 'Holiday Gift Ideas',
          markdown: '- Lego Star Wars set\n- Watercolor kit\n- Kids telescope',
        }),
      });
      expect(patchNoteRes.status).toBe(200);
      const { artifact: patchedNote } = (await patchNoteRes.json()) as { artifact: Artifact };
      expect(patchedNote.title).toBe('Holiday Gift Ideas');
      expect(patchedNote.version).toBe(2);
      expect(patchedNote.content.markdown).toContain('Kids telescope');

      // 2. Check off "Oat milk" on Shared Grocery List -> Kiosk groceryList immediately drops it!
      const listRes = await fetch(`${addr.url}/api/artifacts?spaceId=family:shared&kind=grocery_list`, {
        headers: { 'x-member-id': 'mom' },
      });
      const { artifacts: groceryLists } = (await listRes.json()) as { artifacts: Artifact[] };
      const sharedGrocery = groceryLists[0]!;
      const oatMilk = sharedGrocery.content.items!.find((i) => i.text === 'Oat milk')!;

      const toggleRes = await fetch(
        `${addr.url}/api/artifacts/${sharedGrocery.id}/items/${oatMilk.id}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
          body: JSON.stringify({ checked: true, quantity: '2 cartons' }),
        }
      );
      expect(toggleRes.status).toBe(200);
      const toggled = (await toggleRes.json()) as {
        artifact: Artifact;
        item: { checked: boolean; quantity?: string };
      };
      expect(toggled.item.checked).toBe(true);
      expect(toggled.item.quantity).toBe('2 cartons');

      const kioskDash = (await (
        await fetch(`${addr.url}/api/kiosk/dashboard`, { headers: { 'x-member-id': 'kiosk' } })
      ).json()) as { groceryList: Array<{ id: string; text: string }> };
      expect(kioskDash.groceryList.some((g) => g.text.includes('Oat milk'))).toBe(false);

      // 3. Clear checked items
      const clearRes = await fetch(`${addr.url}/api/artifacts/${sharedGrocery.id}/clear-checked`, {
        method: 'POST',
        headers: { 'x-member-id': 'mom' },
      });
      expect(clearRes.status).toBe(200);
      const cleared = (await clearRes.json()) as { artifact: Artifact; removedCount: number };
      expect(cleared.removedCount).toBe(1);
      expect(cleared.artifact.content.items?.some((i) => i.id === oatMilk.id)).toBe(false);

      // 4. Add & delete individual item, then delete created note artifact -> 404 on re-GET
      const addCheckRes = await fetch(`${addr.url}/api/artifacts/${sharedGrocery.id}/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({ text: 'Sparkling Water', quantity: '1 case' }),
      });
      expect(addCheckRes.status).toBe(201);
      const addedWater = (await addCheckRes.json()) as {
        addedItems: Array<{ id: string; text: string }>;
      };
      const waterId = addedWater.addedItems[0]!.id;

      const delItemRes = await fetch(
        `${addr.url}/api/artifacts/${sharedGrocery.id}/items/${waterId}`,
        {
          method: 'DELETE',
          headers: { 'x-member-id': 'mom' },
        }
      );
      expect(delItemRes.status).toBe(200);

      const delArtRes = await fetch(`${addr.url}/api/artifacts/${note.id}`, {
        method: 'DELETE',
        headers: { 'x-member-id': 'mom' },
      });
      expect(delArtRes.status).toBe(200);

      const reGetRes = await fetch(`${addr.url}/api/artifacts/${note.id}`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(reGetRes.status).toBe(404);
    } finally {
      await hub.stop();
    }
  });
});
