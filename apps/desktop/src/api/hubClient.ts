import { invoke } from '@tauri-apps/api/core';
import type {
  BotManifest,
  BotWorkspace,
  ChatMessage,
  ConfigurableProviderName,
  FamilyMember,
  HouseholdItem,
  LlmProviderName,
  MaskedProviderStatus,
  MemoryEntry,
  NetworkSettings,
  PairedDevice,
  PairingInviteRecord,
  RealtimeEvent,
  Space,
  SpaceId,
  UndoableActionRef,
  UsageSummaryResponse,
} from '@family-os/shared';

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
  authMode: 'bearer' | 'loopback';
  pairedDevice: PairedDevice | null;
  members: Array<FamilyMember & { effectivePermittedSpaces: SpaceId[] }>;
  spaces: Space[];
  activeMemberId: string;
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
}

export interface BotChatResponse {
  userMessage: ChatMessage;
  botReply: ChatMessage;
  provider: LlmProviderName;
  model: string;
  effectiveSpaces: SpaceId[];
  createdItems: HouseholdItem[];
  createdMemories: MemoryEntry[];
  undoableActions: UndoableActionRef[];
}

export interface CreatedPairingInviteResponse {
  invite: PairingInviteRecord;
  code: string;
  pairingUrl: string;
  qrSvg: string;
}

const DEFAULT_HUB_URL = import.meta.env.VITE_HUB_URL ?? 'http://127.0.0.1:4848';
const DEVICE_TOKEN_KEY = 'family_os_device_token';
const DEVICE_LABEL_KEY = 'family_os_device_label';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getStoredDeviceToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(DEVICE_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storeDeviceToken(token: string, deviceLabel?: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEVICE_TOKEN_KEY, token);
    if (deviceLabel) {
      window.localStorage.setItem(DEVICE_LABEL_KEY, deviceLabel);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function clearDeviceToken(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(DEVICE_TOKEN_KEY);
    window.localStorage.removeItem(DEVICE_LABEL_KEY);
  } catch {
    // Ignore
  }
}

async function resolveHubEndpoint(): Promise<{
  hubUrl: string;
  wsUrl: string;
  runtimeLabel: string;
}> {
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

  // If served directly from the @family-os/core hub (including over LAN on mobile!),
  // connect back to the same origin.
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
    const port = window.location.port;
    const isViteDev = port === '1420' || port === '5173';
    if (!isViteDev) {
      const origin = window.location.origin;
      return {
        hubUrl: origin,
        wsUrl: origin.replace(/^http/, 'ws') + '/ws',
        runtimeLabel: getStoredDeviceToken() ? 'Paired PWA · Hub' : 'Mobile PWA · Hub',
      };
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
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    memberId?: string;
    botId?: string;
    spaceId?: SpaceId;
    body?: unknown;
    skipAuthToken?: boolean;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  const token = options.skipAuthToken ? null : getStoredDeviceToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  } else if (options.memberId) {
    headers['x-member-id'] = options.memberId;
  }

  if (options.botId) headers['x-bot-id'] = options.botId;
  if (options.spaceId) headers['x-space-id'] = options.spaceId;

  const res = await fetch(`${hubUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = (await res.json().catch(() => ({}))) as T & {
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    const err = new Error(data.message ?? data.error ?? `Hub HTTP ${res.status}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return data;
}

export class HubClient {
  private hubUrl = DEFAULT_HUB_URL;
  private wsUrl = DEFAULT_HUB_URL.replace(/^http/, 'ws') + '/ws';
  private runtimeLabel = 'Local Hub';

  async ensureEndpoint(): Promise<{ hubUrl: string; wsUrl: string; runtimeLabel: string }> {
    const endpoint = await resolveHubEndpoint();
    this.hubUrl = endpoint.hubUrl;
    this.wsUrl = endpoint.wsUrl;
    this.runtimeLabel = endpoint.runtimeLabel;
    return endpoint;
  }

  async getBootstrapState(memberId?: string, spaceId?: SpaceId): Promise<HubBootstrapState> {
    await this.ensureEndpoint();

    const profiles = await hubFetch<{
      authMode: 'bearer' | 'loopback';
      authenticatedMemberId?: string;
      device?: PairedDevice | null;
      members: Array<FamilyMember & { effectivePermittedSpaces: SpaceId[] }>;
      spaces: Space[];
    }>(this.hubUrl, '/api/profiles', { memberId });

    const preferredId =
      profiles.authMode === 'bearer'
        ? profiles.authenticatedMemberId
        : (memberId ?? profiles.authenticatedMemberId);
    const activeMember =
      profiles.members.find((m) => m.id === preferredId) ?? profiles.members[0]!;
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
      authMode: profiles.authMode ?? 'loopback',
      pairedDevice: profiles.device ?? null,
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
  ): Promise<BotChatResponse> {
    return hubFetch<BotChatResponse>(this.hubUrl, '/api/chat', {
      method: 'POST',
      memberId,
      botId,
      spaceId,
      body: { content },
    });
  }

  async undoAuditAction(
    memberId: string,
    auditId: string
  ): Promise<{ undone: boolean; auditId: string; resourceType: 'memory' | 'item'; deletedResourceId: string }> {
    return hubFetch(this.hubUrl, `/api/audit/${auditId}/undo`, {
      method: 'POST',
      memberId,
    });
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

  // ---------------------------------------------------------------------------
  // Parents-Only Settings, Encrypted Providers & Usage Summary
  // ---------------------------------------------------------------------------

  async getProviders(memberId: string): Promise<MaskedProviderStatus[]> {
    const res = await hubFetch<{ providers: MaskedProviderStatus[] }>(
      this.hubUrl,
      '/api/settings/providers',
      { memberId }
    );
    return res.providers;
  }

  async saveProvider(
    memberId: string,
    provider: ConfigurableProviderName,
    payload: { apiKey?: string; baseUrl?: string; defaultModel?: string; enabled?: boolean }
  ): Promise<MaskedProviderStatus> {
    const res = await hubFetch<{ provider: MaskedProviderStatus }>(
      this.hubUrl,
      `/api/settings/providers/${provider}`,
      {
        method: 'PUT',
        memberId,
        body: payload,
      }
    );
    return res.provider;
  }

  async deleteProvider(
    memberId: string,
    provider: ConfigurableProviderName
  ): Promise<MaskedProviderStatus[]> {
    const res = await hubFetch<{ providers: MaskedProviderStatus[] }>(
      this.hubUrl,
      `/api/settings/providers/${provider}`,
      {
        method: 'DELETE',
        memberId,
      }
    );
    return res.providers;
  }

  async getUsageSummary(memberId: string): Promise<UsageSummaryResponse> {
    return hubFetch<UsageSummaryResponse>(this.hubUrl, '/api/usage/summary', { memberId });
  }

  async getNetworkSettings(memberId: string): Promise<NetworkSettings> {
    return hubFetch<NetworkSettings>(this.hubUrl, '/api/settings/network', { memberId });
  }

  async setLanSharing(memberId: string, lanSharingEnabled: boolean): Promise<NetworkSettings> {
    return hubFetch<NetworkSettings>(this.hubUrl, '/api/settings/network', {
      method: 'PUT',
      memberId,
      body: { lanSharingEnabled },
    });
  }

  // ---------------------------------------------------------------------------
  // QR Device Pairing & Management
  // ---------------------------------------------------------------------------

  async createPairingInvite(
    memberId: string,
    targetMemberId: string,
    deviceLabel: string
  ): Promise<CreatedPairingInviteResponse> {
    return hubFetch<CreatedPairingInviteResponse>(this.hubUrl, '/api/pairing/invites', {
      method: 'POST',
      memberId,
      body: { memberId: targetMemberId, deviceLabel },
    });
  }

  async claimPairingInvite(
    code: string,
    deviceLabel?: string
  ): Promise<{
    token: string;
    device: PairedDevice;
    member: FamilyMember & { effectivePermittedSpaces: SpaceId[] };
  }> {
    await this.ensureEndpoint();
    const res = await hubFetch<{
      token: string;
      device: PairedDevice;
      member: FamilyMember & { effectivePermittedSpaces: SpaceId[] };
    }>(this.hubUrl, '/api/pairing/claim', {
      method: 'POST',
      skipAuthToken: true,
      body: { code, deviceLabel },
    });
    storeDeviceToken(res.token, res.device.deviceLabel);
    return res;
  }

  async listPairedDevices(memberId: string): Promise<PairedDevice[]> {
    const res = await hubFetch<{ devices: PairedDevice[] }>(this.hubUrl, '/api/pairing/devices', {
      memberId,
    });
    return res.devices;
  }

  async revokePairedDevice(memberId: string, deviceId: string): Promise<PairedDevice> {
    const res = await hubFetch<{ device: PairedDevice }>(
      this.hubUrl,
      `/api/pairing/devices/${deviceId}`,
      {
        method: 'DELETE',
        memberId,
      }
    );
    return res.device;
  }

  // ---------------------------------------------------------------------------
  // Space-Isolated Real-Time WebSocket Client
  // ---------------------------------------------------------------------------

  connectWebSocket(
    memberId: string,
    handlers: {
      onEvent: (event: RealtimeEvent) => void;
      onStatusChange?: (connected: boolean) => void;
    }
  ): () => void {
    const token = getStoredDeviceToken();
    const params = new URLSearchParams();
    if (token) {
      params.set('token', token);
    } else {
      params.set('memberId', memberId);
    }

    const socket = new WebSocket(`${this.wsUrl}?${params.toString()}`);

    socket.onopen = () => {
      handlers.onStatusChange?.(true);
    };
    socket.onclose = () => {
      handlers.onStatusChange?.(false);
    };
    socket.onerror = () => {
      handlers.onStatusChange?.(false);
    };
    socket.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(String(evt.data)) as RealtimeEvent;
        handlers.onEvent(parsed);
      } catch {
        // Ignore malformed messages
      }
    };

    return () => {
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    };
  }
}

export const hubClient = new HubClient();
