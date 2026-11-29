import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  BotWorkspace,
  ChatMessage,
  FamilyMember,
  MemoryEntry,
} from '@family-os/shared';
import { BotWorkspacePanel, INSPECTOR_SIDEBAR_ID } from '../BotWorkspacePanel';
import { INSPECTOR_SIDEBAR_STORAGE_KEY } from '../../utils/inspectorSidebarPreference';

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

function stubWindowLocalStorage(values: Record<string, string>): void {
  const store = new Map<string, string>(Object.entries(values));
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    },
  });
}

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
});

const mockMember: FamilyMember = {
  id: 'mom',
  displayName: 'Mom',
  role: 'parent',
  avatarColor: '#6366f1',
  allowedSpaces: ['family:shared', 'family:parents', 'member:mom:private'],
};

const mockWorkspace: BotWorkspace = {
  manifest: {
    id: 'scheduler',
    name: 'Family Scheduler',
    emoji: '📅',
    description: 'Coordinates shared household schedules.',
    max_clearance: ['family:shared'],
    allowed_members: ['all'],
    connectors: [],
    handoffs: { can_message: ['home-chef'], max_depth: 2 },
    model_route: { primary: 'claude-sonnet-4', local_only: false },
    guardrails: { default_risk_tier: 1, rules: ['Confirm calendar edits'] },
  },
  soulMd: '# Family Scheduler Soul\nBe helpful and concise.',
  memoryMd: '# Long-term memory\nSoccer is on Saturdays.',
};

const mockMessages: ChatMessage[] = [
  {
    id: 'msg-1',
    spaceId: 'family:shared',
    botId: 'scheduler',
    senderType: 'member',
    senderId: 'mom',
    content: 'What is on the calendar today?',
    createdAt: '2026-11-29T08:00:00.000Z',
  },
];

const mockMemories: MemoryEntry[] = [
  {
    id: 'mem-1',
    spaceId: 'family:shared',
    botId: 'scheduler',
    title: 'Soccer Practice',
    content: 'Saturdays at 9am',
    createdByMemberId: 'mom',
    createdAt: '2026-11-29T08:00:00.000Z',
  },
];

function renderPanel(workspace: BotWorkspace | null = mockWorkspace, aclNotice: string | null = null): string {
  return renderToStaticMarkup(
    React.createElement(BotWorkspacePanel, {
      member: mockMember,
      activeSpaceId: 'family:shared',
      workspace,
      messages: mockMessages,
      memories: mockMemories,
      undoableActions: [],
      aclNotice,
      onSendMessage: async () => {},
      onAddMemory: async () => {},
      onUndoAction: async () => {},
    })
  );
}

describe('BotWorkspacePanel inspector sidebar toggle', () => {
  it('renders the Soul / Memory / Space inspector open by default when window is unavailable', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    const html = renderPanel();
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain(`aria-controls="${INSPECTOR_SIDEBAR_ID}"`);
    expect(html).toContain('Hide panel');
    expect(html).toContain(`<aside id="${INSPECTOR_SIDEBAR_ID}"`);
    expect(html).toContain('aria-hidden="false"');
    expect(html).not.toContain('w-0 border-l-0');
    expect(html).toContain('SOUL.md');
    expect(html).toContain('MEMORY.md');
    expect(html).toContain('Space DB (1)');
  });

  it('restores collapsed state when localStorage preference is "false"', () => {
    stubWindowLocalStorage({ [INSPECTOR_SIDEBAR_STORAGE_KEY]: 'false' });

    const html = renderPanel();
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(`aria-controls="${INSPECTOR_SIDEBAR_ID}"`);
    expect(html).toContain('Show panel');
    expect(html).toContain(`<aside id="${INSPECTOR_SIDEBAR_ID}"`);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('inert=""');
    expect(html).toContain('w-0 border-l-0');
  });

  it('restores open state when localStorage preference is "true"', () => {
    stubWindowLocalStorage({ [INSPECTOR_SIDEBAR_STORAGE_KEY]: 'true' });

    const html = renderPanel();
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Hide panel');
    expect(html).toContain('aria-hidden="false"');
    expect(html).not.toContain('w-0 border-l-0');
  });

  it('renders workspace fallback notice cleanly when workspace is null', () => {
    const html = renderPanel(null, 'Access denied by Space ACL.');
    expect(html).toContain('Access denied by Space ACL.');
    expect(html).not.toContain(INSPECTOR_SIDEBAR_ID);
  });

  it('renders clickable Artifact Updated chips under bot replies when messageArtifactUpdates is supplied', () => {
    const html = renderToStaticMarkup(
      React.createElement(BotWorkspacePanel, {
        member: mockMember,
        activeSpaceId: 'family:shared',
        workspace: mockWorkspace,
        messages: [
          ...mockMessages,
          {
            id: 'msg-bot-1',
            spaceId: 'family:shared',
            botId: 'scheduler',
            senderType: 'bot',
            senderId: 'scheduler',
            content: 'Handed off to Home Chef to add Milk and Coffee.',
            createdAt: '2026-11-29T08:01:00.000Z',
          },
        ],
        memories: mockMemories,
        undoableActions: [],
        messageArtifactUpdates: {
          'msg-bot-1': [
            {
              artifactId: 'art_grocery_1',
              spaceId: 'family:shared',
              title: 'Shared Grocery List',
              kind: 'grocery_list',
              addedItems: ['Milk', 'Coffee'],
              viaBotId: 'home-chef',
            },
          ],
        },
        aclNotice: null,
        onSendMessage: async () => {},
        onAddMemory: async () => {},
        onUndoAction: async () => {},
        onOpenArtifact: () => {},
      })
    );
    expect(html).toContain('Shared Grocery List (+Milk, +Coffee) · Open');
  });

  it('renders clickable Calendar Updated chips under bot replies when messageCalendarUpdates is supplied', () => {
    const html = renderToStaticMarkup(
      React.createElement(BotWorkspacePanel, {
        member: mockMember,
        activeSpaceId: 'family:shared',
        workspace: mockWorkspace,
        messages: [
          ...mockMessages,
          {
            id: 'msg-bot-cal-1',
            spaceId: 'family:shared',
            botId: 'scheduler',
            senderType: 'bot',
            senderId: 'scheduler',
            content: 'Scheduled Dentist for tomorrow at 3:00 PM.',
            createdAt: '2026-11-29T08:02:00.000Z',
          },
        ],
        memories: mockMemories,
        undoableActions: [],
        messageCalendarUpdates: {
          'msg-bot-cal-1': [
            {
              eventId: 'cal_dentist_1',
              title: 'Dentist',
              startAt: '2026-11-30T15:00:00.000Z',
              endAt: '2026-11-30T16:00:00.000Z',
              spaceId: 'family:shared',
            },
          ],
        },
        aclNotice: null,
        onSendMessage: async () => {},
        onAddMemory: async () => {},
        onUndoAction: async () => {},
        onOpenCalendar: () => {},
      })
    );
    expect(html).toContain('Calendar Updated: Dentist');
    expect(html).toContain('· Open');
  });
});
