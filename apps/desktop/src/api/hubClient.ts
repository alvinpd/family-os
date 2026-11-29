import { invoke } from '@tauri-apps/api/core';
import type {
  Artifact,
  ArtifactContent,
  ArtifactItemInput,
  ArtifactKind,
  ArtifactUpdateSummary,
  Automation,
  AutomationCreateInput,
  AutomationRun,
  AutomationUpdateInput,
  BackupConfig,
  BackupRestoreResult,
  BackupRunResult,
  BackupStatusResponse,
  BotManifest,
  BotWorkspace,
  CalendarConflict,
  CalendarEvent,
  CalendarEventCategory,
  CalendarEventCreateInput,
  CalendarEventUpdateInput,
  CalendarUpdateSummary,
  ChatMessage,
  ChecklistItem,
  ChildLimits,
  ChildLimitsUpdateInput,
  Chore,
  ConfigurableProviderName,
  ConnectorConfigInput,
  ConnectorId,
  ConnectorInvocationResult,
  FamilyMember,
  HostSecuritySettings,
  HostSessionStatus,
  HouseholdItem,
  InterBotMessageRecord,
  KioskDashboard,
  KioskElevationStatus,
  LlmProviderName,
  MaskedConnectorStatus,
  MaskedProviderStatus,
  MemberPinStatus,
  MemoryEntry,
  NetworkSettings,
  PairedDevice,
  PairingInviteRecord,
  RealtimeEvent,
  Space,
  SpaceId,
  Suggestion,
  SuggestionStatus,
  UndoableActionRef,
  UsageSummaryResponse,
  VaultDocument,
  WeeklyStudySummary,
} from '@family-os/shared';

export interface BiometricAvailability {
  available: boolean;
  implemented: boolean;
  platform: string;
  provider: string;
  reason: string;
}

export interface BiometricAuthResult {
  verified: boolean;
  implemented: boolean;
  provider: string;
  message: string;
}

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
  locked: boolean;
  requestedMemberId: string;
  hostSession: HostSessionStatus | null;
  kioskElevation: KioskElevationStatus | null;
  securitySettings: HostSecuritySettings | null;
  members: Array<
    FamilyMember & {
      effectivePermittedSpaces: SpaceId[];
      hasPin?: boolean;
      lockedUntil?: string | null;
    }
  >;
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
  artifactUpdates?: ArtifactUpdateSummary[];
  calendarUpdates?: CalendarUpdateSummary[];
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

// Short-lived host session & kiosk elevation tokens are held strictly in memory
let activeHostSessionToken: string | null = null;
let activeKioskElevationToken: string | null = null;

export function getHostSessionToken(): string | null {
  return activeHostSessionToken;
}

export function setHostSessionToken(token: string | null): void {
  activeHostSessionToken = token;
}

export function getKioskElevationToken(): string | null {
  return activeKioskElevationToken;
}

export function setKioskElevationToken(token: string | null): void {
  activeKioskElevationToken = token;
}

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
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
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

  if (!options.skipAuthToken) {
    if (activeHostSessionToken) {
      headers['x-host-session'] = activeHostSessionToken;
    }
    if (activeKioskElevationToken) {
      headers['x-kiosk-elevation'] = activeKioskElevationToken;
    }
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
      requestedMemberId?: string;
      locked?: boolean;
      hostSession?: HostSessionStatus | null;
      kioskElevation?: KioskElevationStatus | null;
      securitySettings?: HostSecuritySettings | null;
      device?: PairedDevice | null;
      members: Array<
        FamilyMember & {
          effectivePermittedSpaces: SpaceId[];
          hasPin?: boolean;
          lockedUntil?: string | null;
        }
      >;
      spaces: Space[];
    }>(this.hubUrl, '/api/profiles', { memberId });

    const preferredId =
      profiles.authMode === 'bearer'
        ? profiles.authenticatedMemberId
        : profiles.locked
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
      locked: Boolean(profiles.locked),
      requestedMemberId: profiles.requestedMemberId ?? activeMember.id,
      hostSession: profiles.hostSession ?? null,
      kioskElevation: profiles.kioskElevation ?? null,
      securitySettings: profiles.securitySettings ?? null,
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
    verifiedWithPin: boolean,
    pin?: string
  ): Promise<HouseholdItem> {
    const res = await hubFetch<{ item: HouseholdItem }>(
      this.hubUrl,
      `/api/items/${itemId}/approve`,
      {
        method: 'POST',
        memberId,
        botId,
        spaceId,
        body: { optionId, verifiedWithPin, ...(pin ? { pin } : {}) },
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
  ): Promise<{
    undone: boolean;
    auditId: string;
    resourceType: 'memory' | 'item' | 'artifact' | 'calendar_event';
    deletedResourceId: string;
    artifact?: Artifact;
    calendarEvent?: CalendarEvent;
  }> {
    return hubFetch(this.hubUrl, `/api/audit/${auditId}/undo`, {
      method: 'POST',
      memberId,
    });
  }

  // ---------------------------------------------------------------------------
  // Phase 6: Shared Family Calendar
  // ---------------------------------------------------------------------------

  async listCalendarEvents(
    memberId: string,
    options?: {
      from?: string;
      to?: string;
      spaceId?: SpaceId;
      memberId?: string;
      category?: CalendarEventCategory;
      includeWorkFreeBusy?: boolean;
    }
  ): Promise<{ events: CalendarEvent[]; conflicts: CalendarConflict[] }> {
    const params = new URLSearchParams();
    if (options?.from) params.set('from', options.from);
    if (options?.to) params.set('to', options.to);
    if (options?.spaceId) params.set('spaceId', options.spaceId);
    if (options?.memberId) params.set('memberId', options.memberId);
    if (options?.category) params.set('category', options.category);
    if (options?.includeWorkFreeBusy !== undefined) {
      params.set('includeWorkFreeBusy', String(options.includeWorkFreeBusy));
    }
    const qs = params.toString() ? `?${params.toString()}` : '';
    return hubFetch<{ events: CalendarEvent[]; conflicts: CalendarConflict[] }>(
      this.hubUrl,
      `/api/calendar/events${qs}`,
      { memberId }
    );
  }

  async createCalendarEvent(
    memberId: string,
    input: CalendarEventCreateInput
  ): Promise<{ event: CalendarEvent; auditId: string }> {
    return hubFetch<{ event: CalendarEvent; auditId: string }>(
      this.hubUrl,
      '/api/calendar/events',
      {
        method: 'POST',
        memberId,
        spaceId: input.spaceId,
        body: input,
      }
    );
  }

  async updateCalendarEvent(
    memberId: string,
    eventId: string,
    patch: CalendarEventUpdateInput
  ): Promise<{ event: CalendarEvent; auditId: string }> {
    return hubFetch<{ event: CalendarEvent; auditId: string }>(
      this.hubUrl,
      `/api/calendar/events/${eventId}`,
      {
        method: 'PATCH',
        memberId,
        body: patch,
      }
    );
  }

  async deleteCalendarEvent(
    memberId: string,
    eventId: string
  ): Promise<{ deleted: boolean; eventId: string; auditId: string }> {
    return hubFetch<{ deleted: boolean; eventId: string; auditId: string }>(
      this.hubUrl,
      `/api/calendar/events/${eventId}`,
      {
        method: 'DELETE',
        memberId,
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Space-Scoped Household Artifacts
  // ---------------------------------------------------------------------------

  async listArtifacts(
    memberId: string,
    options?: { spaceId?: SpaceId; kind?: ArtifactKind }
  ): Promise<Artifact[]> {
    const params = new URLSearchParams();
    if (options?.spaceId) params.set('spaceId', options.spaceId);
    if (options?.kind) params.set('kind', options.kind);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await hubFetch<{ artifacts: Artifact[] }>(
      this.hubUrl,
      `/api/artifacts${qs}`,
      { memberId }
    );
    return res.artifacts;
  }

  async getArtifact(memberId: string, artifactId: string): Promise<Artifact> {
    const res = await hubFetch<{ artifact: Artifact }>(
      this.hubUrl,
      `/api/artifacts/${artifactId}`,
      { memberId }
    );
    return res.artifact;
  }

  async createArtifact(
    memberId: string,
    input: {
      spaceId: SpaceId;
      kind: ArtifactKind;
      title: string;
      ownerBotId?: string;
      content?: ArtifactContent;
      markdown?: string;
    }
  ): Promise<{ artifact: Artifact; auditId: string }> {
    return hubFetch<{ artifact: Artifact; auditId: string }>(this.hubUrl, '/api/artifacts', {
      method: 'POST',
      memberId,
      spaceId: input.spaceId,
      body: input,
    });
  }

  async updateArtifact(
    memberId: string,
    artifactId: string,
    patch: { title?: string; content?: ArtifactContent; markdown?: string }
  ): Promise<{ artifact: Artifact; auditId: string }> {
    return hubFetch<{ artifact: Artifact; auditId: string }>(
      this.hubUrl,
      `/api/artifacts/${artifactId}`,
      {
        method: 'PATCH',
        memberId,
        body: patch,
      }
    );
  }

  async addArtifactItems(
    memberId: string,
    artifactId: string,
    items: ArtifactItemInput[]
  ): Promise<{
    artifact: Artifact;
    addedItems: ChecklistItem[];
    dedupedItems: string[];
    auditId: string | null;
  }> {
    return hubFetch(this.hubUrl, `/api/artifacts/${artifactId}/items`, {
      method: 'POST',
      memberId,
      body: { items },
    });
  }

  async updateArtifactItem(
    memberId: string,
    artifactId: string,
    itemId: string,
    patch: {
      checked?: boolean;
      text?: string;
      quantity?: string | null;
      category?: string | null;
    }
  ): Promise<{ artifact: Artifact; item: ChecklistItem; auditId: string }> {
    return hubFetch(this.hubUrl, `/api/artifacts/${artifactId}/items/${itemId}`, {
      method: 'PATCH',
      memberId,
      body: patch,
    });
  }

  async deleteArtifactItem(
    memberId: string,
    artifactId: string,
    itemId: string
  ): Promise<{ artifact: Artifact; deletedItemId: string; auditId: string }> {
    return hubFetch(this.hubUrl, `/api/artifacts/${artifactId}/items/${itemId}`, {
      method: 'DELETE',
      memberId,
    });
  }

  async clearCheckedArtifactItems(
    memberId: string,
    artifactId: string
  ): Promise<{ artifact: Artifact; removedCount: number; auditId: string | null }> {
    return hubFetch(this.hubUrl, `/api/artifacts/${artifactId}/clear-checked`, {
      method: 'POST',
      memberId,
    });
  }

  async deleteArtifact(
    memberId: string,
    artifactId: string
  ): Promise<{ deleted: boolean; artifactId: string }> {
    return hubFetch(this.hubUrl, `/api/artifacts/${artifactId}`, {
      method: 'DELETE',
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
  // Phase 3: Automations & Read-Only Look-Around Suggestions
  // ---------------------------------------------------------------------------

  async listAutomations(memberId: string, spaceId?: SpaceId): Promise<Automation[]> {
    const qs = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : '';
    const res = await hubFetch<{ automations: Automation[] }>(
      this.hubUrl,
      `/api/automations${qs}`,
      { memberId }
    );
    return res.automations;
  }

  async createAutomation(
    memberId: string,
    input: AutomationCreateInput
  ): Promise<Automation> {
    const res = await hubFetch<{ automation: Automation }>(this.hubUrl, '/api/automations', {
      method: 'POST',
      memberId,
      spaceId: input.spaceId,
      body: input,
    });
    return res.automation;
  }

  async updateAutomation(
    memberId: string,
    id: string,
    patch: AutomationUpdateInput
  ): Promise<Automation> {
    const res = await hubFetch<{ automation: Automation }>(
      this.hubUrl,
      `/api/automations/${id}`,
      {
        method: 'PATCH',
        memberId,
        body: patch,
      }
    );
    return res.automation;
  }

  async deleteAutomation(memberId: string, id: string): Promise<boolean> {
    const res = await hubFetch<{ deleted: boolean }>(this.hubUrl, `/api/automations/${id}`, {
      method: 'DELETE',
      memberId,
    });
    return res.deleted;
  }

  async triggerAutomation(memberId: string, id: string): Promise<AutomationRun> {
    const res = await hubFetch<{ run: AutomationRun }>(
      this.hubUrl,
      `/api/automations/${id}/trigger`,
      {
        method: 'POST',
        memberId,
      }
    );
    return res.run;
  }

  async listAutomationRuns(memberId: string, automationId?: string): Promise<AutomationRun[]> {
    const qs = automationId ? `?automationId=${encodeURIComponent(automationId)}` : '';
    const res = await hubFetch<{ runs: AutomationRun[] }>(
      this.hubUrl,
      `/api/automations/runs${qs}`,
      { memberId }
    );
    return res.runs;
  }

  async listSuggestions(
    memberId: string,
    spaceId?: SpaceId,
    status?: SuggestionStatus
  ): Promise<Suggestion[]> {
    const params = new URLSearchParams();
    if (spaceId) params.set('spaceId', spaceId);
    if (status) params.set('status', status);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await hubFetch<{ suggestions: Suggestion[] }>(
      this.hubUrl,
      `/api/suggestions${qs}`,
      { memberId }
    );
    return res.suggestions;
  }

  async runLookAround(
    memberId: string,
    spaceId?: SpaceId
  ): Promise<{ suggestions: Suggestion[]; created: number; readOnlyMode: boolean }> {
    return hubFetch(this.hubUrl, '/api/suggestions/look-around', {
      method: 'POST',
      memberId,
      body: spaceId ? { spaceId } : {},
    });
  }

  async promoteSuggestion(
    memberId: string,
    suggestionId: string
  ): Promise<{ suggestion: Suggestion; item: HouseholdItem }> {
    return hubFetch(this.hubUrl, `/api/suggestions/${suggestionId}/promote`, {
      method: 'POST',
      memberId,
    });
  }

  async dismissSuggestion(memberId: string, suggestionId: string): Promise<Suggestion> {
    const res = await hubFetch<{ suggestion: Suggestion }>(
      this.hubUrl,
      `/api/suggestions/${suggestionId}/dismiss`,
      {
        method: 'POST',
        memberId,
      }
    );
    return res.suggestion;
  }

  // ---------------------------------------------------------------------------
  // Phase 3: Encrypted Space-Scoped File Vault & FTS5 Search
  // ---------------------------------------------------------------------------

  async listVaultDocuments(
    memberId: string,
    options?: { spaceId?: SpaceId; query?: string }
  ): Promise<VaultDocument[]> {
    const params = new URLSearchParams();
    if (options?.spaceId) params.set('spaceId', options.spaceId);
    if (options?.query?.trim()) params.set('q', options.query.trim());
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await hubFetch<{ documents: VaultDocument[] }>(
      this.hubUrl,
      `/api/vault/documents${qs}`,
      { memberId }
    );
    return res.documents;
  }

  async uploadVaultDocument(
    memberId: string,
    input: {
      filename: string;
      mimeType: string;
      spaceId: SpaceId;
      contentBase64: string;
      tags?: string[];
      metadata?: Record<string, unknown>;
    }
  ): Promise<VaultDocument> {
    const res = await hubFetch<{ document: VaultDocument }>(
      this.hubUrl,
      '/api/vault/documents',
      {
        method: 'POST',
        memberId,
        spaceId: input.spaceId,
        body: input,
      }
    );
    return res.document;
  }

  async downloadVaultDocument(
    memberId: string,
    docId: string,
    fallbackFilename: string
  ): Promise<{ blob: Blob; filename: string }> {
    await this.ensureEndpoint();
    const headers: Record<string, string> = {};
    const token = getStoredDeviceToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    } else {
      headers['x-member-id'] = memberId;
    }
    if (activeHostSessionToken) {
      headers['x-host-session'] = activeHostSessionToken;
    }
    if (activeKioskElevationToken) {
      headers['x-kiosk-elevation'] = activeKioskElevationToken;
    }

    const res = await fetch(`${this.hubUrl}/api/vault/documents/${docId}/download`, {
      method: 'GET',
      headers,
    });
    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(errJson.message ?? `Download failed (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    return { blob, filename: fallbackFilename };
  }

  async deleteVaultDocument(memberId: string, docId: string): Promise<boolean> {
    const res = await hubFetch<{ deleted: boolean }>(
      this.hubUrl,
      `/api/vault/documents/${docId}`,
      {
        method: 'DELETE',
        memberId,
      }
    );
    return res.deleted;
  }

  // ---------------------------------------------------------------------------
  // Phase 3: Token-Isolated MCP Connectors & Inter-Bot Orchestration
  // ---------------------------------------------------------------------------

  async listConnectors(memberId: string): Promise<MaskedConnectorStatus[]> {
    const res = await hubFetch<{ connectors: MaskedConnectorStatus[] }>(
      this.hubUrl,
      '/api/connectors',
      { memberId }
    );
    return res.connectors;
  }

  async saveConnector(
    memberId: string,
    input: ConnectorConfigInput
  ): Promise<MaskedConnectorStatus> {
    const res = await hubFetch<{ connector: MaskedConnectorStatus }>(
      this.hubUrl,
      `/api/connectors/${input.connectorId}`,
      {
        method: 'PUT',
        memberId,
        body: input,
      }
    );
    return res.connector;
  }

  async deleteConnector(
    memberId: string,
    connectorId: ConnectorId
  ): Promise<MaskedConnectorStatus[]> {
    const res = await hubFetch<{ connectors: MaskedConnectorStatus[] }>(
      this.hubUrl,
      `/api/connectors/${connectorId}`,
      {
        method: 'DELETE',
        memberId,
      }
    );
    return res.connectors;
  }

  async invokeConnectorTool(
    memberId: string,
    botId: string,
    spaceId: SpaceId,
    connectorId: ConnectorId,
    toolName: string,
    args: Record<string, unknown> = {},
    verifiedWithPin = false
  ): Promise<ConnectorInvocationResult> {
    await this.ensureEndpoint();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-bot-id': botId,
      'x-space-id': spaceId,
    };
    const token = getStoredDeviceToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    } else {
      headers['x-member-id'] = memberId;
    }
    if (activeHostSessionToken) {
      headers['x-host-session'] = activeHostSessionToken;
    }
    if (activeKioskElevationToken) {
      headers['x-kiosk-elevation'] = activeKioskElevationToken;
    }

    const res = await fetch(`${this.hubUrl}/api/connectors/${connectorId}/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ toolName, args, verifiedWithPin }),
    });
    const data = (await res.json()) as ConnectorInvocationResult & { message?: string };
    if (res.status >= 400 && !data.outcome) {
      throw new Error(data.message ?? `Connector error (${res.status})`);
    }
    return data;
  }

  async listOrchestrationMessages(
    memberId: string,
    spaceId?: SpaceId
  ): Promise<InterBotMessageRecord[]> {
    const qs = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : '';
    const res = await hubFetch<{ messages: InterBotMessageRecord[] }>(
      this.hubUrl,
      `/api/orchestration/messages${qs}`,
      { memberId }
    );
    return res.messages;
  }

  async sendOrchestrationMessage(
    memberId: string,
    input: {
      fromBotId: string;
      toBotId: string;
      spaceId: SpaceId;
      subject: string;
      body: string;
      itemId?: string;
    }
  ): Promise<{ message: InterBotMessageRecord; botReply: ChatMessage }> {
    return hubFetch(this.hubUrl, '/api/orchestration/messages', {
      method: 'POST',
      memberId,
      spaceId: input.spaceId,
      body: input,
    });
  }

  // ---------------------------------------------------------------------------
  // Phase 4: Host Security, PIN Step-Up, Biometric Stub, Supervision, Kiosk & Backup
  // ---------------------------------------------------------------------------

  async getBiometricAvailability(): Promise<BiometricAvailability> {
    if (isTauriRuntime()) {
      try {
        return await invoke<BiometricAvailability>('get_biometric_availability');
      } catch {
        // Fallback when Tauri bridge unavailable
      }
    }
    return {
      available: false,
      implemented: false,
      platform: 'web',
      provider: 'Windows Hello / Touch ID',
      reason: 'OS biometric verification hook is stubbed in the Tauri shell; use PIN verification.',
    };
  }

  async requestBiometricVerification(reason: string): Promise<BiometricAuthResult> {
    if (isTauriRuntime()) {
      try {
        return await invoke<BiometricAuthResult>('request_biometric_verification', { reason });
      } catch {
        // Fallback
      }
    }
    return {
      verified: false,
      implemented: false,
      provider: 'Windows Hello / Touch ID',
      message: `OS biometric hook is not enabled in browser mode (requested for: ${reason}). Use PIN verification.`,
    };
  }

  async unlockProfile(
    memberId: string,
    pin?: string,
    idleTimeoutMs?: number
  ): Promise<{ token: string; session: HostSessionStatus; member: FamilyMember }> {
    await this.ensureEndpoint();
    const res = await hubFetch<{
      token: string;
      session: HostSessionStatus;
      member: FamilyMember;
    }>(this.hubUrl, '/api/auth/unlock', {
      method: 'POST',
      skipAuthToken: true,
      body: { memberId, pin, idleTimeoutMs },
    });
    setHostSessionToken(res.token);
    return res;
  }

  async lockHostSession(): Promise<void> {
    await this.ensureEndpoint();
    await hubFetch(this.hubUrl, '/api/auth/lock', {
      method: 'POST',
    }).catch(() => undefined);
    setHostSessionToken(null);
  }

  async getHostSessionStatus(memberId: string, peek = true): Promise<{
    locked: boolean;
    memberId: string;
    role: string;
    effectiveClearance: SpaceId[];
    hasFreshPin: boolean;
    session: HostSessionStatus | null;
  }> {
    return hubFetch(this.hubUrl, `/api/auth/session${peek ? '?peek=true' : ''}`, {
      memberId,
    });
  }

  async confirmTier3StepUp(
    memberId: string,
    pin: string
  ): Promise<{ verified: true; memberId: string; pinVerifiedAt: string; freshPinExpiresAt: string }> {
    return hubFetch(this.hubUrl, '/api/auth/step-up', {
      method: 'POST',
      memberId,
      body: { pin },
    });
  }

  async getSecuritySettings(memberId: string): Promise<HostSecuritySettings> {
    const res = await hubFetch<{ settings: HostSecuritySettings }>(
      this.hubUrl,
      '/api/security/settings',
      { memberId }
    );
    return res.settings;
  }

  async updateSecuritySettings(
    memberId: string,
    patch: Partial<HostSecuritySettings>
  ): Promise<HostSecuritySettings> {
    const res = await hubFetch<{ settings: HostSecuritySettings }>(
      this.hubUrl,
      '/api/security/settings',
      {
        method: 'PUT',
        memberId,
        body: patch,
      }
    );
    return res.settings;
  }

  async listPinStatuses(memberId: string): Promise<MemberPinStatus[]> {
    const res = await hubFetch<{ pins: MemberPinStatus[] }>(
      this.hubUrl,
      '/api/security/pins',
      { memberId }
    );
    return res.pins;
  }

  async setMemberPin(
    actorMemberId: string,
    input: { targetMemberId?: string; pin: string; currentPin?: string }
  ): Promise<MemberPinStatus> {
    const res = await hubFetch<{ pinStatus: MemberPinStatus }>(
      this.hubUrl,
      '/api/security/pin',
      {
        method: 'POST',
        memberId: actorMemberId,
        body: input,
      }
    );
    return res.pinStatus;
  }

  async listSupervisionLimits(memberId: string): Promise<ChildLimits[]> {
    const res = await hubFetch<{ limits: ChildLimits[] }>(
      this.hubUrl,
      '/api/supervision/limits',
      { memberId }
    );
    return res.limits;
  }

  async getMyLimitStatus(memberId: string): Promise<{
    limits: ChildLimits;
    messagesUsedToday: number;
    remainingMessages: number | null;
    inQuietHours: boolean;
  }> {
    return hubFetch(this.hubUrl, '/api/supervision/my-limits', { memberId });
  }

  async updateSupervisionLimits(
    memberId: string,
    targetMemberId: string,
    patch: ChildLimitsUpdateInput
  ): Promise<ChildLimits> {
    const res = await hubFetch<{ limits: ChildLimits }>(
      this.hubUrl,
      `/api/supervision/limits/${targetMemberId}`,
      {
        method: 'PUT',
        memberId,
        body: patch,
      }
    );
    return res.limits;
  }

  async getWeeklyStudySummary(memberId: string, days = 7): Promise<WeeklyStudySummary> {
    return hubFetch<WeeklyStudySummary>(
      this.hubUrl,
      `/api/study/summary?days=${days}`,
      { memberId }
    );
  }

  async getKioskDashboard(memberId = 'kiosk'): Promise<KioskDashboard> {
    return hubFetch<KioskDashboard>(this.hubUrl, '/api/kiosk/dashboard', { memberId });
  }

  async listChores(memberId: string): Promise<Chore[]> {
    const res = await hubFetch<{ chores: Chore[] }>(this.hubUrl, '/api/chores', { memberId });
    return res.chores;
  }

  async toggleKioskChore(
    memberId: string,
    choreId: string,
    avatarMemberId?: string
  ): Promise<Chore> {
    const res = await hubFetch<{ chore: Chore }>(
      this.hubUrl,
      `/api/kiosk/chores/${choreId}/toggle`,
      {
        method: 'POST',
        memberId,
        body: avatarMemberId ? { avatarMemberId } : {},
      }
    );
    return res.chore;
  }

  async elevateKiosk(
    parentMemberId: string,
    pin: string,
    durationMs?: number
  ): Promise<{ token: string; elevation: KioskElevationStatus }> {
    const res = await hubFetch<{ token: string; elevation: KioskElevationStatus }>(
      this.hubUrl,
      '/api/kiosk/elevate',
      {
        method: 'POST',
        memberId: 'kiosk',
        body: { parentMemberId, pin, durationMs },
      }
    );
    setKioskElevationToken(res.token);
    return res;
  }

  async endKioskElevation(): Promise<void> {
    await hubFetch(this.hubUrl, '/api/kiosk/elevation/end', {
      method: 'POST',
      memberId: 'kiosk',
    }).catch(() => undefined);
    setKioskElevationToken(null);
  }

  async getBackupStatus(memberId: string): Promise<BackupStatusResponse> {
    return hubFetch<BackupStatusResponse>(this.hubUrl, '/api/backup/status', { memberId });
  }

  async updateBackupConfig(
    memberId: string,
    input: {
      targetDir?: string;
      enabled?: boolean;
      cronExpr?: string;
      retentionCount?: number;
      passphrase?: string;
    }
  ): Promise<BackupConfig> {
    const res = await hubFetch<{ config: BackupConfig }>(this.hubUrl, '/api/backup/config', {
      method: 'PUT',
      memberId,
      body: input,
    });
    return res.config;
  }

  async runBackupNow(
    memberId: string,
    input: { passphrase?: string; targetDir?: string; retentionCount?: number }
  ): Promise<BackupRunResult> {
    return hubFetch<BackupRunResult>(this.hubUrl, '/api/backup/run', {
      method: 'POST',
      memberId,
      body: input,
    });
  }

  async verifyBackupArchive(
    memberId: string,
    archivePath: string,
    passphrase: string
  ): Promise<{ valid: true; createdAt: string; entryCount: number }> {
    return hubFetch(this.hubUrl, '/api/backup/verify', {
      method: 'POST',
      memberId,
      body: { archivePath, passphrase },
    });
  }

  async restoreBackupArchive(
    memberId: string,
    archivePath: string,
    passphrase: string
  ): Promise<BackupRestoreResult> {
    return hubFetch<BackupRestoreResult>(this.hubUrl, '/api/backup/restore', {
      method: 'POST',
      memberId,
      body: { archivePath, passphrase },
    });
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
