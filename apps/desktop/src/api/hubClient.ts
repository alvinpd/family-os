import { invoke } from '@tauri-apps/api/core';
import type {
  BotManifest,
  BotWorkspace,
  ChatMessage,
  FamilyMember,
  HouseholdItem,
  MemoryEntry,
  Space,
  SpaceId,
} from '@family-orca/shared';

export interface TauriHubStatus {
  running: boolean;
  managedByTauri: boolean;
  host: string;
  port: number;
  hubUrl: string;
  wsUrl: string;
  mode: string;
  message: string;
}

export interface BotRosterEntry {
  manifest: BotManifest;
  accessible: boolean;
  effectiveSpaces: SpaceId[];
  reason: string;
}

export interface HubBootstrapState {
  hubUrl: string;
  wsUrl: string;
  runtimeLabel: string;
  members: Array<FamilyMember & { effectivePermittedSpaces: SpaceId[] }>;
  spaces: Space[];
  activeMemberId: string;
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
}

const DEFAULT_HUB_URL = import.meta.env.VITE_HUB_URL ?? 'http://127.0.0.1:4848';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function resolveHubEndpoint(): Promise<{ hubUrl: string; wsUrl: string; runtimeLabel: string }> {
  if (isTauriRuntime()) {
    try {
      let status = await invoke<TauriHubStatus>('get_hub_status');
      if (!status.running) {
        status = await invoke<TauriHubStatus>('ensure_hub_running');
      }
      return {
        hubUrl: status.hubUrl,
        wsUrl: status.wsUrl,
        runtimeLabel: status.managedByTauri ? 'Tauri v2 · Managed Hub' : 'Tauri v2 · Local Hub',
      };
    } catch {
      // Fallback to default localhost hub if Tauri command is unavailable
    }
  }

  return {
    hubUrl: DEFAULT_HUB_URL,
    wsUrl: DEFAULT_HUB_URL.replace(/^http/, 'ws') + '/ws',
    runtimeLabel: 'Vite · Local Hub',
  };
}

async function hubFetch<T>(
  hubUrl: string,
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT';
    memberId?: string;
    botId?: string;
    spaceId?: SpaceId;
    body?: unknown;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (options.memberId) headers['x-member-id'] = options.memberId;
  if (options.botId) headers['x-bot-id'] = options.botId;
  if (options.spaceId) headers['x-space-id'] = options.spaceId;

  const res = await fetch(`${hubUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = (await res.json()) as T & { message?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.message ?? data.error ?? `Hub HTTP ${res.status}`);
  }
  return data;
}

export class HubClient {
  private hubUrl = DEFAULT_HUB_URL;
  private wsUrl = DEFAULT_HUB_URL.replace(/^http/, 'ws') + '/ws';
  private runtimeLabel = 'Local Hub';

  async getBootstrapState(memberId?: string, spaceId?: SpaceId): Promise<HubBootstrapState> {
    const endpoint = await resolveHubEndpoint();
    this.hubUrl = endpoint.hubUrl;
    this.wsUrl = endpoint.wsUrl;
    this.runtimeLabel = endpoint.runtimeLabel;

    const profiles = await hubFetch<{
      members: Array<FamilyMember & { effectivePermittedSpaces: SpaceId[] }>;
      spaces: Space[];
    }>(this.hubUrl, '/api/profiles');

    const activeMember =
      profiles.members.find((m) => m.id === memberId) ?? profiles.members[0]!;
    const activeSpaceId: SpaceId =
      spaceId && activeMember.effectivePermittedSpaces.includes(spaceId)
        ? spaceId
        : (activeMember.effectivePermittedSpaces[0] ?? 'family:shared');

    const botsRes = await hubFetch<{ memberId: string; bots: BotRosterEntry[] }>(
      this.hubUrl,
      '/api/bots?includeRestricted=true',
      { memberId: activeMember.id }
    );

    return {
      hubUrl: this.hubUrl,
      wsUrl: this.wsUrl,
      runtimeLabel: this.runtimeLabel,
      members: profiles.members,
      spaces: profiles.spaces,
      activeMemberId: activeMember.id,
      activeSpaceId,
      bots: botsRes.bots,
    };
  }

  async getBotWorkspace(memberId: string, botId: string): Promise<BotWorkspace> {
    return hubFetch<BotWorkspace>(this.hubUrl, `/api/bots/${botId}`, { memberId });
  }

  async listItems(memberId: string, botId: string, spaceId: SpaceId): Promise<HouseholdItem[]> {
    const res = await hubFetch<{ items: HouseholdItem[] }>(this.hubUrl, '/api/items', {
      memberId,
      botId,
      spaceId,
    });
    return res.items;
  }

  async approveNeedsYou(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    itemId: string,
    optionId: string,
    verifiedWithPin: boolean
  ): Promise<HouseholdItem> {
    const res = await hubFetch<{ item: HouseholdItem }>(
      this.hubUrl,
      `/api/items/${itemId}/approve`,
      {
        method: 'POST',
        memberId,
        botId,
        spaceId,
        body: { optionId, verifiedWithPin },
      }
    );
    return res.item;
  }

  async listMessages(memberId: string, botId: string, spaceId: SpaceId): Promise<ChatMessage[]> {
    const res = await hubFetch<{ messages: ChatMessage[] }>(this.hubUrl, '/api/messages', {
      memberId,
      botId,
      spaceId,
    });
    return res.messages;
  }

  async sendMessage(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    content: string
  ): Promise<{ userMessage: ChatMessage; botReply: ChatMessage }> {
    return hubFetch<{ userMessage: ChatMessage; botReply: ChatMessage }>(
      this.hubUrl,
      '/api/chat',
      {
        method: 'POST',
        memberId,
        botId,
        spaceId,
        body: { content },
      }
    );
  }

  async listMemories(memberId: string, botId: string, spaceId: SpaceId): Promise<MemoryEntry[]> {
    const res = await hubFetch<{ entries: MemoryEntry[] }>(this.hubUrl, '/api/memory', {
      memberId,
      botId,
      spaceId,
    });
    return res.entries;
  }

  async addMemory(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    title: string,
    content: string
  ): Promise<MemoryEntry> {
    const res = await hubFetch<{ entry: MemoryEntry }>(this.hubUrl, '/api/memory', {
      method: 'POST',
      memberId,
      botId,
      spaceId,
      body: { title, content },
    });
    return res.entry;
  }
}

export const hubClient = new HubClient();
