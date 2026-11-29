import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { CalendarConflict, CalendarEvent, RealtimeEvent } from '@family-os/shared';
import { FamilyOsHub, HouseholdDatabase, parseCalendarIntent } from '../index.js';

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
      usage: { input_tokens: 80, output_tokens: 40 },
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

describe('Natural-Language Calendar Intent Parser', () => {
  it('parses schedule/add/list phrases cleanly without clashing with grocery intents', () => {
    const refNow = new Date(2026, 10, 29, 10, 0, 0, 0); // Sunday Nov 29, 2026

    const dentist = parseCalendarIntent('schedule dentist tomorrow at 3pm', refNow, 'mom');
    expect(dentist.matched).toBe(true);
    if (dentist.matched && dentist.action === 'create') {
      expect(dentist.title).toBe('Dentist');
      expect(dentist.category).toBe('medical');
      const start = new Date(dentist.startAt);
      expect(start.getFullYear()).toBe(2026);
      expect(start.getMonth()).toBe(10);
      expect(start.getDate()).toBe(30);
      expect(start.getHours()).toBe(15);
      expect(start.getMinutes()).toBe(0);
    }

    const soccer = parseCalendarIntent('add soccer game Friday at 5pm', refNow, 'dad');
    expect(soccer.matched).toBe(true);
    if (soccer.matched && soccer.action === 'create') {
      expect(soccer.title).toBe('Soccer Game');
      expect(soccer.category).toBe('sports');
      const start = new Date(soccer.startAt);
      expect(start.getDay()).toBe(5); // Friday
      expect(start.getHours()).toBe(17);
    }

    const listQuery = parseCalendarIntent("what's on the calendar this week?", refNow, 'mom');
    expect(listQuery).toMatchObject({
      matched: true,
      action: 'list',
      rangeLabel: 'this week',
    });

    expect(parseCalendarIntent('no more milk and coffee', refNow, 'mom').matched).toBe(false);
    expect(parseCalendarIntent('add oat milk to grocery list', refNow, 'mom').matched).toBe(false);
    expect(parseCalendarIntent("what's on the grocery list?", refNow, 'mom').matched).toBe(false);
  });
});

describe('Shared Family Calendar — ACL, Free/Busy, Conflicts, Scheduler & Kiosk', () => {
  it('enforces Space-ACL zero-leakage across REST and live WebSockets for child (leo), dad, and kiosk', async () => {
    const tmp = createTempDir('family-os-cal-acl-');
    const fixedNow = new Date(2026, 10, 29, 10, 0, 0, 0);
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'cal-acl-test-key',
      automationTickIntervalMs: 0,
      clock: () => fixedNow,
    });

    const addr = await hub.start();
    try {
      // 1. Mom sees shared, parents-only, and mom private seeded events
      const momListRes = await fetch(`${addr.url}/api/calendar/events`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(momListRes.status).toBe(200);
      const momData = (await momListRes.json()) as { events: CalendarEvent[] };
      expect(momData.events.some((e) => e.spaceId === 'family:shared' && e.title === 'Leo Soccer Practice')).toBe(true);
      expect(momData.events.some((e) => e.spaceId === 'family:parents' && e.title === 'Tax Advisor Review')).toBe(true);
      expect(momData.events.some((e) => e.spaceId === 'member:mom:private' && e.title === 'Personal Wellness Reminder')).toBe(true);

      const parentsEvent = momData.events.find((e) => e.spaceId === 'family:parents')!;
      const momPrivateEvent = momData.events.find((e) => e.spaceId === 'member:mom:private')!;

      // 2. Leo & Kiosk see ONLY family:shared (never parents or mom private)
      for (const actor of ['leo', 'kiosk']) {
        const listRes = await fetch(`${addr.url}/api/calendar/events`, {
          headers: { 'x-member-id': actor },
        });
        expect(listRes.status).toBe(200);
        const raw = await listRes.text();
        expect(raw).not.toContain('Tax Advisor Review');
        expect(raw).not.toContain('Personal Wellness Reminder');
        const parsed = JSON.parse(raw) as { events: CalendarEvent[] };
        expect(parsed.events.every((e) => e.spaceId === 'family:shared')).toBe(true);

        // 403 reading family:parents or member:mom:private directly or by query param
        expect(
          (await fetch(`${addr.url}/api/calendar/events?spaceId=family:parents`, {
            headers: { 'x-member-id': actor },
          })).status
        ).toBe(403);
        expect(
          (await fetch(`${addr.url}/api/calendar/events?spaceId=member:mom:private`, {
            headers: { 'x-member-id': actor },
          })).status
        ).toBe(403);
        expect(
          (await fetch(`${addr.url}/api/calendar/events/${parentsEvent.id}`, {
            headers: { 'x-member-id': actor },
          })).status
        ).toBe(403);
        expect(
          (await fetch(`${addr.url}/api/calendar/events/${momPrivateEvent.id}`, {
            headers: { 'x-member-id': actor },
          })).status
        ).toBe(403);

        // 403 creating/editing/deleting restricted events
        expect(
          (await fetch(`${addr.url}/api/calendar/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-member-id': actor },
            body: JSON.stringify({
              spaceId: 'family:parents',
              title: 'Bypass Attempt',
              startAt: new Date(2026, 10, 30, 10, 0).toISOString(),
              endAt: new Date(2026, 10, 30, 11, 0).toISOString(),
            }),
          })).status
        ).toBe(403);
        expect(
          (await fetch(`${addr.url}/api/calendar/events/${parentsEvent.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', 'x-member-id': actor },
            body: JSON.stringify({ title: 'Tampered' }),
          })).status
        ).toBe(403);
        expect(
          (await fetch(`${addr.url}/api/calendar/events/${parentsEvent.id}`, {
            method: 'DELETE',
            headers: { 'x-member-id': actor },
          })).status
        ).toBe(403);
      }

      // Kiosk cannot write even to family:shared
      expect(
        (await fetch(`${addr.url}/api/calendar/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-member-id': 'kiosk' },
          body: JSON.stringify({
            spaceId: 'family:shared',
            title: 'Kiosk Unauthorized Create',
            startAt: new Date(2026, 10, 30, 10, 0).toISOString(),
            endAt: new Date(2026, 10, 30, 11, 0).toISOString(),
          }),
        })).status
      ).toBe(403);

      // Dad cannot read/edit/delete Mom's private event
      expect(
        (await fetch(`${addr.url}/api/calendar/events/${momPrivateEvent.id}`, {
          headers: { 'x-member-id': 'dad' },
        })).status
      ).toBe(403);

      // 3. WebSocket isolation: Leo receives family:shared calendar.updated and NEVER receives family:parents
      const momWs = await openWsClient(`${addr.wsUrl}?memberId=mom`);
      const leoWs = await openWsClient(`${addr.wsUrl}?memberId=leo`);
      try {
        await Promise.all([
          momWs.waitForEvent((e) => e.type === 'hub:ready'),
          leoWs.waitForEvent((e) => e.type === 'hub:ready'),
        ]);

        const secretStart = new Date(2026, 11, 2, 12, 0).toISOString();
        const secretEnd = new Date(2026, 11, 2, 13, 0).toISOString();
        const parentCreateRes = await fetch(`${addr.url}/api/calendar/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
          body: JSON.stringify({
            spaceId: 'family:parents',
            title: 'Parents Estate Planning Call',
            startAt: secretStart,
            endAt: secretEnd,
            memberIds: ['mom', 'dad'],
          }),
        });
        expect(parentCreateRes.status).toBe(201);

        await momWs.waitForEvent(
          (e) =>
            e.type === 'calendar.updated' &&
            e.spaceId === 'family:parents' &&
            (e.payload.event as CalendarEvent)?.title === 'Parents Estate Planning Call'
        );

        const sharedCreateRes = await fetch(`${addr.url}/api/calendar/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
          body: JSON.stringify({
            spaceId: 'family:shared',
            title: 'Family Board Game Night',
            startAt: new Date(2026, 11, 2, 19, 0).toISOString(),
            endAt: new Date(2026, 11, 2, 20, 30).toISOString(),
            memberIds: ['mom', 'dad', 'maya', 'leo'],
          }),
        });
        expect(sharedCreateRes.status).toBe(201);

        await leoWs.waitForEvent(
          (e) =>
            e.type === 'calendar.updated' &&
            e.spaceId === 'family:shared' &&
            (e.payload.event as CalendarEvent)?.title === 'Family Board Game Night'
        );

        expect(
          leoWs.events.some(
            (e) =>
              e.spaceId === 'family:parents' ||
              JSON.stringify(e).includes('Parents Estate Planning Call')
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

  it('merges freebusy_only work-calendar blocks with confidential details stripped and detects scheduling conflicts', async () => {
    const tmp = createTempDir('family-os-cal-conflicts-');
    const fixedNow = new Date(2026, 10, 29, 10, 0, 0, 0);
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: false,
      masterKey: 'cal-conflicts-key',
      automationTickIntervalMs: 0,
      clock: () => fixedNow,
    });

    const addr = await hub.start();
    try {
      const workStart = new Date(2026, 10, 30, 16, 0).toISOString();
      const workEnd = new Date(2026, 10, 30, 17, 0).toISOString();

      hub.connectorGateway.setMockCalendarEvents([
        {
          id: 'work_secret_1',
          calendar: 'work',
          start: workStart,
          end: workEnd,
          title: 'Secret M&A Executive Review',
          summary: 'Secret M&A Executive Review',
          description: 'Confidential compensation numbers and layoff plan.',
          location: 'Suite 900 / Private Zoom',
          attendees: ['ceo@acme.example', 'board@acme.example'],
          status: 'busy',
        },
      ]);

      // Create two overlapping shared events for Leo + a shared pickup overlapping the work block
      const evtARes = await fetch(`${addr.url}/api/calendar/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          spaceId: 'family:shared',
          title: 'Leo Soccer Pickup',
          startAt: new Date(2026, 10, 30, 16, 30).toISOString(),
          endAt: new Date(2026, 10, 30, 17, 30).toISOString(),
          memberIds: ['leo', 'dad'],
          category: 'sports',
        }),
      });
      expect(evtARes.status).toBe(201);
      const { event: evtA } = (await evtARes.json()) as { event: CalendarEvent };

      const evtBRes = await fetch(`${addr.url}/api/calendar/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          spaceId: 'family:shared',
          title: 'Leo Violin Lesson',
          startAt: new Date(2026, 10, 30, 17, 0).toISOString(),
          endAt: new Date(2026, 10, 30, 18, 0).toISOString(),
          memberIds: ['leo'],
          category: 'school',
        }),
      });
      expect(evtBRes.status).toBe(201);
      const { event: evtB } = (await evtBRes.json()) as { event: CalendarEvent };

      // Non-overlapping back-to-back event for Leo (18:00 - 19:00) -> no conflict
      await fetch(`${addr.url}/api/calendar/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          spaceId: 'family:shared',
          title: 'Family Dinner',
          startAt: new Date(2026, 10, 30, 18, 0).toISOString(),
          endAt: new Date(2026, 10, 30, 19, 0).toISOString(),
          memberIds: ['leo', 'mom'],
          category: 'family',
        }),
      });

      // Overlapping event for Maya only (17:00 - 18:00) -> disjoint from Leo, no conflict with evtB
      await fetch(`${addr.url}/api/calendar/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          spaceId: 'family:shared',
          title: 'Maya Art Workshop',
          startAt: new Date(2026, 10, 30, 17, 0).toISOString(),
          endAt: new Date(2026, 10, 30, 18, 0).toISOString(),
          memberIds: ['maya'],
          category: 'school',
        }),
      });

      const listRes = await fetch(`${addr.url}/api/calendar/events?includeWorkFreeBusy=true`, {
        headers: { 'x-member-id': 'leo' },
      });
      expect(listRes.status).toBe(200);
      const rawJson = await listRes.text();

      // Work calendar sensitive metadata MUST NEVER leak
      expect(rawJson).not.toContain('Secret M&A Executive Review');
      expect(rawJson).not.toContain('compensation');
      expect(rawJson).not.toContain('Suite 900');
      expect(rawJson).not.toContain('ceo@acme.example');

      const data = JSON.parse(rawJson) as {
        events: CalendarEvent[];
        conflicts: CalendarConflict[];
      };

      const workBlock = data.events.find((e) => e.category === 'work_busy');
      expect(workBlock).toBeDefined();
      expect(workBlock?.title).toBe('Busy (Work)');
      expect(workBlock?.attenuated).toBe(true);
      expect(workBlock?.source).toBe('work_freebusy');
      expect(workBlock?.description).toBeUndefined();
      expect(workBlock?.location).toBeUndefined();

      // Conflicts include:
      // 1. evtA (Leo Soccer Pickup 16:30-17:30) vs evtB (Leo Violin Lesson 17:00-18:00) on member 'leo'
      // 2. workBlock (16:00-17:00) vs evtA (16:30-17:30)
      expect(
        data.conflicts.some(
          (c) =>
            ((c.eventAId === evtA.id && c.eventBId === evtB.id) ||
              (c.eventAId === evtB.id && c.eventBId === evtA.id)) &&
            c.memberIds.includes('leo')
        )
      ).toBe(true);
      expect(
        data.conflicts.some(
          (c) =>
            (c.eventAId === workBlock!.id && c.eventBId === evtA.id) ||
            (c.eventAId === evtA.id && c.eventBId === workBlock!.id)
        )
      ).toBe(true);
      // Exactly 2 conflicts (Maya Art Workshop and back-to-back Family Dinner must NOT conflict)
      expect(data.conflicts).toHaveLength(2);

      // Toggle off includeWorkFreeBusy
      const noWorkRes = await fetch(`${addr.url}/api/calendar/events?includeWorkFreeBusy=false`, {
        headers: { 'x-member-id': 'mom' },
      });
      const noWorkData = (await noWorkRes.json()) as {
        events: CalendarEvent[];
        conflicts: CalendarConflict[];
      };
      expect(noWorkData.events.some((e) => e.category === 'work_busy')).toBe(false);
      expect(noWorkData.conflicts).toHaveLength(1);
    } finally {
      await hub.stop();
    }
  });

  it('schedules events via Family Scheduler (mock + live LLM), syncs Kitchen Kiosk todaySchedule, and supports Tier 1 undo', async () => {
    const tmp = createTempDir('family-os-cal-scheduler-');
    const fixedNow = new Date(2026, 10, 29, 10, 0, 0, 0); // Sunday Nov 29, 2026
    const hub = new FamilyOsHub({
      dataDir: tmp,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'cal-scheduler-key',
      automationTickIntervalMs: 0,
      clock: () => fixedNow,
    });

    const addr = await hub.start();
    try {
      // 1. Schedule tomorrow ("schedule dentist tomorrow at 3pm")
      const dentistRes = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'schedule dentist tomorrow at 3pm' }),
      });
      expect(dentistRes.status).toBe(201);
      const dentistBody = (await dentistRes.json()) as {
        botReply: { content: string };
        calendarUpdates: Array<{
          eventId: string;
          title: string;
          startAt: string;
          endAt: string;
          spaceId: string;
        }>;
        undoableActions: Array<{ auditId: string; action: string; undone: boolean }>;
      };

      expect(dentistBody.calendarUpdates).toHaveLength(1);
      expect(dentistBody.calendarUpdates[0]?.title.toLowerCase()).toContain('dentist');
      expect(dentistBody.calendarUpdates[0]?.spaceId).toBe('family:shared');
      const dentistStart = new Date(dentistBody.calendarUpdates[0]!.startAt);
      expect(dentistStart.getDate()).toBe(30);
      expect(dentistStart.getHours()).toBe(15);

      const calUndo = dentistBody.undoableActions.find((u) => u.action === 'calendar:create');
      expect(calUndo).toBeDefined();

      // 2. Schedule an event for TODAY ("schedule eye exam today at 3pm") -> syncs directly to Kitchen Kiosk todaySchedule!
      const todayRes = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: 'schedule eye exam today at 3pm' }),
      });
      expect(todayRes.status).toBe(201);
      const todayBody = (await todayRes.json()) as {
        calendarUpdates: Array<{ eventId: string; title: string }>;
        undoableActions: Array<{ auditId: string; action: string }>;
      };
      expect(todayBody.calendarUpdates).toHaveLength(1);
      const todayUndo = todayBody.undoableActions.find((u) => u.action === 'calendar:create')!;

      const kioskRes = await fetch(`${addr.url}/api/kiosk/dashboard`, {
        headers: { 'x-member-id': 'kiosk' },
      });
      expect(kioskRes.status).toBe(200);
      const kioskDash = (await kioskRes.json()) as {
        todaySchedule: Array<{ id: string; title: string; source: string }>;
      };
      expect(
        kioskDash.todaySchedule.some(
          (item) => item.id === todayBody.calendarUpdates[0]!.eventId && item.source === 'calendar'
        )
      ).toBe(true);
      // Seeded today events also come from calendar_events
      expect(
        kioskDash.todaySchedule.some(
          (item) => item.title === 'Leo Soccer Practice' && item.source === 'calendar'
        )
      ).toBe(true);

      // 3. Query calendar in natural language ("what's on the calendar this week?")
      const listChatRes = await fetch(`${addr.url}/api/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-member-id': 'mom',
          'x-bot-id': 'scheduler',
          'x-space-id': 'family:shared',
        },
        body: JSON.stringify({ content: "what's on the calendar this week?" }),
      });
      expect(listChatRes.status).toBe(201);
      const listChatBody = (await listChatRes.json()) as {
        botReply: { content: string };
      };
      expect(listChatBody.botReply.content).toContain('Dentist');
      expect(listChatBody.botReply.content).toContain('Eye Exam');

      // 4. Undo today's eye exam via Tier 1 1-tap undo -> removed from calendar and Kitchen Kiosk
      const undoRes = await fetch(`${addr.url}/api/audit/${todayUndo.auditId}/undo`, {
        method: 'POST',
        headers: { 'x-member-id': 'mom' },
      });
      expect(undoRes.status).toBe(200);

      const kioskAfterUndo = (await (
        await fetch(`${addr.url}/api/kiosk/dashboard`, { headers: { 'x-member-id': 'kiosk' } })
      ).json()) as { todaySchedule: Array<{ id: string }> };
      expect(
        kioskAfterUndo.todaySchedule.some((s) => s.id === todayBody.calendarUpdates[0]!.eventId)
      ).toBe(false);

      // 5. Live LLM mode (Anthropic tool_use + safety net)
      const mom = hub.repository.getMember('mom')!;
      hub.secretStore.setProviderConfig({
        provider: 'anthropic',
        apiKey: 'sk-ant-test-calendar-key',
        enabled: true,
      });

      const fetchSpy = vi.fn<typeof fetch>().mockResolvedValueOnce(
        makeAnthropicResponse('I have added that to the shared family calendar.', [
          {
            id: 'tu_cal_1',
            name: 'create_calendar_event',
            input: {
              title: 'Soccer Game',
              startAt: new Date(2026, 11, 4, 17, 0).toISOString(),
              endAt: new Date(2026, 11, 4, 18, 0).toISOString(),
              category: 'sports',
              memberIds: ['leo', 'dad'],
            },
          },
        ])
      );
      (hub.llmRouter as unknown as { fetchImpl: typeof fetch }).fetchImpl = fetchSpy;

      const schedulerBot = hub.botLoader.loadBot('scheduler').manifest;
      const liveResult = await hub.sendUserMessageAndReply(
        mom,
        schedulerBot,
        'family:shared',
        'add soccer game Friday at 5pm'
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(liveResult.calendarUpdates).toHaveLength(1);
      expect(liveResult.calendarUpdates[0]?.title).toBe('Soccer Game');
    } finally {
      await hub.stop();
    }
  });

  it('supports full REST CRUD lifecycle and idempotent v6 upgrade seeding', async () => {
    const tmp = createTempDir('family-os-cal-rest-');
    const dbPath = path.join(tmp, 'household.db');

    // First verify database schema migration v6 exists cleanly
    const rawDb = new HouseholdDatabase(dbPath);
    const migRow = rawDb.get<{ version: number; name: string }>(
      'SELECT version, name FROM schema_migrations WHERE version = 6'
    );
    expect(migRow).toEqual({ version: 6, name: 'phase6_shared_family_calendar' });
    rawDb.close();

    const hub = new FamilyOsHub({
      dataDir: tmp,
      dbPath,
      templatesDir: TEMPLATES_DIR,
      host: '127.0.0.1',
      port: 0,
      seedDemo: true,
      masterKey: 'cal-rest-key',
      automationTickIntervalMs: 0,
    });

    const addr = await hub.start();
    try {
      // Idempotent seeding check: calling seedStarterCalendarEventsIfEmpty again does not duplicate rows
      const countBefore = hub.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM calendar_events');
      hub.seedStarterCalendarEventsIfEmpty();
      const countAfter = hub.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM calendar_events');
      expect(countAfter?.cnt).toBe(countBefore?.cnt);
      expect(Number(countBefore?.cnt ?? 0)).toBeGreaterThanOrEqual(8);

      // POST create
      const createRes = await fetch(`${addr.url}/api/calendar/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          spaceId: 'family:shared',
          title: 'School Science Fair',
          description: 'Bring tri-fold display board',
          location: 'Gymnasium',
          startAt: new Date(2026, 11, 5, 10, 0).toISOString(),
          endAt: new Date(2026, 11, 5, 12, 0).toISOString(),
          allDay: false,
          memberIds: ['maya', 'mom'],
          category: 'school',
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { event: CalendarEvent; auditId: string };
      expect(created.event.title).toBe('School Science Fair');
      expect(created.event.source).toBe('local');
      expect(created.event.memberIds).toEqual(['maya', 'mom']);

      // GET single
      const getRes = await fetch(`${addr.url}/api/calendar/events/${created.event.id}`, {
        headers: { 'x-member-id': 'maya' },
      });
      expect(getRes.status).toBe(200);
      const fetched = (await getRes.json()) as { event: CalendarEvent };
      expect(fetched.event.location).toBe('Gymnasium');

      // PATCH update
      const patchRes = await fetch(`${addr.url}/api/calendar/events/${created.event.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-member-id': 'mom' },
        body: JSON.stringify({
          title: 'Regional Science Fair',
          location: 'Auditorium',
          memberIds: ['maya', 'mom', 'dad'],
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { event: CalendarEvent };
      expect(patched.event.title).toBe('Regional Science Fair');
      expect(patched.event.location).toBe('Auditorium');
      expect(patched.event.memberIds).toEqual(['maya', 'mom', 'dad']);

      // DELETE
      const delRes = await fetch(`${addr.url}/api/calendar/events/${created.event.id}`, {
        method: 'DELETE',
        headers: { 'x-member-id': 'mom' },
      });
      expect(delRes.status).toBe(200);
      const deleted = (await delRes.json()) as { deleted: boolean; eventId: string };
      expect(deleted.deleted).toBe(true);

      // Re-GET returns 404
      const reGetRes = await fetch(`${addr.url}/api/calendar/events/${created.event.id}`, {
        headers: { 'x-member-id': 'mom' },
      });
      expect(reGetRes.status).toBe(404);
    } finally {
      await hub.stop();
    }
  });
});
