import crypto from 'node:crypto';
import {
  ConnectorConfigInputSchema,
  ConnectorIdSchema,
  computeEffectiveSpaces,
  evaluateActionTier,
  type AccessContext,
  type ActionRiskTier,
  type BotManifest,
  type ConnectorConfigInput,
  type ConnectorId,
  type ConnectorInvocationResult,
  type ConnectorScope,
  type FamilyMember,
  type HouseholdItem,
  type NeedsYouAsk,
  type RealtimeEventType,
  type SpaceId,
  type MaskedConnectorStatus,
} from '@family-os/shared';
import type { HubEventBus } from '../automations/event-bus.js';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import { maskApiKey, type SecretStore } from '../secrets/secret-store.js';
import type { LocalFolderWatcher } from '../vault/folder-watcher.js';

export interface ConnectorEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

export interface CalendarEventRecord {
  id: string;
  calendar: 'family' | 'work' | string;
  start: string;
  end: string;
  title?: string;
  summary?: string;
  description?: string;
  location?: string;
  attendees?: string[];
  status?: 'busy' | 'confirmed' | 'tentative';
}

export interface HomeAssistantEntityState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
}

interface StoredConnectorConfig {
  connectorId: ConnectorId;
  enabled: boolean;
  baseUrl?: string;
  apiToken?: string;
  username?: string;
  watchDir?: string;
  targetSpaceId?: SpaceId;
  settings?: Record<string, unknown>;
  updatedAt: string;
}

const CONNECTOR_ALIASES: Record<ConnectorId, string[]> = {
  calendar: ['calendar', 'family-calendar', 'google-calendar', 'caldav'],
  'home-assistant': ['home-assistant', 'smart-home'],
  'local-inbox': ['local-inbox', 'bills-vault'],
};

const CONNECTOR_META: Record<
  ConnectorId,
  {
    name: string;
    description: string;
    defaultBaseUrl: string;
    availableTools: string[];
    defaultBadges: string[];
  }
> = {
  calendar: {
    name: 'Family & Work Calendar (CalDAV / Google)',
    description:
      'Reads family schedule & work availability with gateway-enforced freebusy_only attenuation.',
    defaultBaseUrl: 'https://www.googleapis.com/calendar/v3',
    availableTools: ['list_events', 'check_conflicts', 'create_event'],
    defaultBadges: ['work_calendar: freebusy_only'],
  },
  'home-assistant': {
    name: 'Home Assistant (Local LAN)',
    description:
      'Controls lights & climate at Tier 1 while gating locks & security alarms to Tier 3 parents.',
    defaultBaseUrl: 'http://homeassistant.local:8123',
    availableTools: [
      'get_states',
      'call_service',
      'light.turn_on',
      'light.turn_off',
      'climate.set_temperature',
      'lock.unlock',
      'lock.lock',
      'alarm_control_panel.alarm_disarm',
    ],
    defaultBadges: ['lights/climate: Tier 1', 'locks/alarm: Tier 3 parents'],
  },
  'local-inbox': {
    name: 'Local Folder Inbox Watcher',
    description:
      'Watches a local folder and ingests new files into the encrypted space-scoped Vault with SHA-256 dedup.',
    defaultBaseUrl: 'local://inbox-watcher',
    availableTools: ['status', 'scan_now'],
    defaultBadges: ['parents_only: ingest', 'sha256: dedup'],
  },
};

const DEFAULT_MOCK_CALENDAR_EVENTS: CalendarEventRecord[] = [
  {
    id: 'cal_work_1',
    calendar: 'work',
    start: '2026-11-30T16:00:00.000Z',
    end: '2026-11-30T17:00:00.000Z',
    title: 'Confidential Q4 Board Budget Review',
    summary: 'Confidential Q4 Board Budget Review',
    description: 'Executive compensation and M&A roadmap.',
    location: 'Boardroom A / Zoom 991-224',
    attendees: ['ceo@acme.example', 'cfo@acme.example'],
    status: 'busy',
  },
  {
    id: 'cal_family_1',
    calendar: 'family',
    start: '2026-11-30T16:30:00.000Z',
    end: '2026-11-30T17:30:00.000Z',
    title: 'Leo Soccer Pickup',
    summary: 'Leo Soccer Pickup',
    description: 'North Field Gate 2',
    location: 'North Field',
    attendees: ['mom', 'dad', 'leo'],
    status: 'confirmed',
  },
];

const DEFAULT_MOCK_HOME_STATES: HomeAssistantEntityState[] = [
  {
    entity_id: 'light.living_room',
    state: 'off',
    attributes: { friendly_name: 'Living Room Lights', brightness: 180 },
  },
  {
    entity_id: 'climate.main_thermostat',
    state: 'heat',
    attributes: { friendly_name: 'Main Thermostat', temperature: 70, current_temperature: 69 },
  },
  {
    entity_id: 'lock.front_door',
    state: 'locked',
    attributes: { friendly_name: 'Front Door Lock' },
  },
  {
    entity_id: 'alarm_control_panel.home_security',
    state: 'armed_home',
    attributes: { friendly_name: 'Home Security Panel' },
  },
];

/**
 * Token-Isolated MCP & Connector Gateway.
 *
 * - Raw API keys/OAuth tokens live exclusively in AES-256-GCM `SecretStore` (`connector:<id>`).
 * - Credentials are NEVER exposed to bots, prompts, UI payloads, or audit logs.
 * - Enforces `bot.yaml` connector membership, scopes, `denied_actions`, scope attenuation
 *   (`freebusy_only`, `smart_locks: tier3_parents_only`), and `evaluateActionTier`.
 */
export class ConnectorGateway {
  private readonly fetchImpl: typeof fetch;
  private mockCalendarEvents: CalendarEventRecord[] = DEFAULT_MOCK_CALENDAR_EVENTS.map((e) => ({
    ...e,
  }));
  private mockHomeStates: HomeAssistantEntityState[] = DEFAULT_MOCK_HOME_STATES.map((s) => ({
    ...s,
    attributes: { ...s.attributes },
  }));

  constructor(
    private readonly secretStore: SecretStore,
    private readonly repository: PolicyRepository,
    private readonly folderWatcher?: LocalFolderWatcher,
    private readonly eventBus?: HubEventBus,
    private readonly eventSink?: ConnectorEventSink,
    options?: { fetchImpl?: typeof fetch }
  ) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  setMockCalendarEvents(events: CalendarEventRecord[]): void {
    this.mockCalendarEvents = events.map((e) => ({ ...e }));
  }

  setMockHomeStates(states: HomeAssistantEntityState[]): void {
    this.mockHomeStates = states.map((s) => ({
      ...s,
      attributes: { ...s.attributes },
    }));
  }

  // ---------------------------------------------------------------------------
  // Parents-Only Encrypted Connector Configuration
  // ---------------------------------------------------------------------------

  listMaskedConnectors(member: FamilyMember): MaskedConnectorStatus[] {
    this.requireParent(member, 'connectors:list');
    const ids: ConnectorId[] = ['calendar', 'home-assistant', 'local-inbox'];
    return ids.map((id) => this.toMaskedStatus(id, this.getStoredConfig(id)));
  }

  saveConnectorConfig(
    member: FamilyMember,
    rawInput: ConnectorConfigInput
  ): MaskedConnectorStatus {
    this.requireParent(member, `connectors:put:${rawInput.connectorId}`);
    const parsed = ConnectorConfigInputSchema.parse(rawInput);
    const existing = this.getStoredConfig(parsed.connectorId);

    const apiToken =
      parsed.apiToken !== undefined && parsed.apiToken.trim().length > 0
        ? parsed.apiToken.trim()
        : existing?.apiToken;

    const record: StoredConnectorConfig = {
      connectorId: parsed.connectorId,
      enabled: parsed.enabled,
      baseUrl: parsed.baseUrl?.trim() || existing?.baseUrl || CONNECTOR_META[parsed.connectorId].defaultBaseUrl,
      apiToken,
      username: parsed.username?.trim() || existing?.username,
      watchDir: parsed.watchDir?.trim() || existing?.watchDir,
      targetSpaceId: parsed.targetSpaceId ?? existing?.targetSpaceId ?? 'family:parents',
      settings: parsed.settings ?? existing?.settings,
      updatedAt: new Date().toISOString(),
    };

    this.secretStore.setSecret(`connector:${parsed.connectorId}`, JSON.stringify(record));

    if (parsed.connectorId === 'local-inbox' && this.folderWatcher && record.watchDir) {
      this.folderWatcher.configure(member, {
        watchDir: record.watchDir,
        targetSpaceId: record.targetSpaceId ?? 'family:parents',
        enabled: record.enabled,
      });
    }

    this.repository.recordAudit({
      actorMemberId: member.id,
      action: `connectors:put:${parsed.connectorId}`,
      outcome: 'allowed',
      riskTier: 2,
      reason: `Updated encrypted connector configuration for "${parsed.connectorId}".`,
      metadata: {
        connectorId: parsed.connectorId,
        enabled: record.enabled,
        hasToken: Boolean(record.apiToken),
        baseUrl: record.baseUrl,
      },
    });

    return this.toMaskedStatus(parsed.connectorId, record);
  }

  deleteConnectorConfig(member: FamilyMember, rawId: string): boolean {
    const connectorId = ConnectorIdSchema.parse(rawId);
    this.requireParent(member, `connectors:delete:${connectorId}`);
    const deleted = this.secretStore.deleteSecret(`connector:${connectorId}`);
    if (connectorId === 'local-inbox' && this.folderWatcher) {
      this.folderWatcher.stop();
    }

    this.repository.recordAudit({
      actorMemberId: member.id,
      action: `connectors:delete:${connectorId}`,
      outcome: 'allowed',
      riskTier: 2,
      reason: `Removed encrypted connector configuration for "${connectorId}".`,
      metadata: { connectorId, deleted },
    });

    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Scoped Tool Invocation & Scope Attenuation
  // ---------------------------------------------------------------------------

  async invokeConnectorTool(
    ctx: AccessContext,
    rawConnectorId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options?: { verifiedWithPin?: boolean; emitEvents?: boolean }
  ): Promise<ConnectorInvocationResult> {
    const connectorId = ConnectorIdSchema.parse(rawConnectorId);
    const effective = computeEffectiveSpaces(ctx);

    if (effective.length === 0) {
      const reason = `Connector "${connectorId}" blocked: member "${ctx.member.id}" has empty EffectiveSpaces for bot "${ctx.bot.id}" in "${ctx.activeSpace}".`;
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: `connector:${connectorId}:${toolName}`,
        outcome: 'denied',
        riskTier: 2,
        reason,
      });
      return {
        connectorId,
        toolName,
        outcome: 'denied',
        riskTier: 2,
        attenuated: false,
        appliedAttenuations: [],
        reason,
        auditId: audit.id,
      };
    }

    const botConnector = this.findBotConnectorScope(ctx.bot, connectorId);
    if (!botConnector) {
      const reason = `Bot "${ctx.bot.id}" manifest (bot.yaml) does not grant access to connector "${connectorId}".`;
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: `connector:${connectorId}:${toolName}`,
        outcome: 'denied',
        riskTier: 2,
        reason,
      });
      return {
        connectorId,
        toolName,
        outcome: 'denied',
        riskTier: 2,
        attenuated: false,
        appliedAttenuations: [],
        reason,
        auditId: audit.id,
      };
    }

    // Check explicit denied_actions in bot.yaml
    if (botConnector.denied_actions.includes(toolName)) {
      const reason = `Connector "${connectorId}" explicitly denies action "${toolName}" in bot "${ctx.bot.id}" manifest.`;
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: `connector:${connectorId}:${toolName}`,
        outcome: 'denied',
        riskTier: 2,
        reason,
      });
      return {
        connectorId,
        toolName,
        outcome: 'denied',
        riskTier: 2,
        attenuated: false,
        appliedAttenuations: [],
        reason,
        auditId: audit.id,
      };
    }

    if (connectorId === 'calendar') {
      return this.invokeCalendar(ctx, botConnector, toolName, args, options);
    }
    if (connectorId === 'home-assistant') {
      return this.invokeHomeAssistant(ctx, botConnector, toolName, args, options);
    }
    return this.invokeLocalInbox(ctx, toolName, options);
  }

  private async invokeCalendar(
    ctx: AccessContext,
    botConnector: ConnectorScope,
    toolName: string,
    args: Record<string, unknown>,
    options?: { emitEvents?: boolean }
  ): Promise<ConnectorInvocationResult> {
    const attenuationValues = Object.values(botConnector.attenuation);
    const hasFreeBusyAttenuation =
      attenuationValues.includes('freebusy_only') ||
      botConnector.scopes.includes('freebusy_only');
    const isGlobalFreeBusy =
      botConnector.attenuation.calendar === 'freebusy_only' ||
      botConnector.attenuation.all === 'freebusy_only' ||
      botConnector.scopes.includes('freebusy_only');

    if (toolName === 'list_events' || toolName === 'check_conflicts') {
      const tierDecision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: toolName,
        riskTier: 0,
        connector: botConnector.connector,
      });
      if (!tierDecision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: `connector:calendar:${toolName}`,
          outcome: 'denied',
          riskTier: 0,
          reason: tierDecision.reason,
        });
        return {
          connectorId: 'calendar',
          toolName,
          outcome: 'denied',
          riskTier: 0,
          attenuated: false,
          appliedAttenuations: [],
          reason: tierDecision.reason,
          auditId: audit.id,
        };
      }

      const rawEvents = await this.fetchCalendarEvents(args);
      const attenuatedEvents = rawEvents.map((evt) => {
        const shouldAttenuate =
          isGlobalFreeBusy ||
          (hasFreeBusyAttenuation && evt.calendar !== 'family');
        if (shouldAttenuate) {
          // Strip title, summary, description, location, and attendees at the gateway layer
          return {
            start: evt.start,
            end: evt.end,
            status: 'busy' as const,
          };
        }
        return evt;
      });

      const appliedAttenuations = hasFreeBusyAttenuation ? ['freebusy_only'] : [];

      if (toolName === 'check_conflicts') {
        const conflicts = this.detectCalendarConflicts(attenuatedEvents);
        if (conflicts.length > 0 && options?.emitEvents !== false && this.eventBus) {
          await this.eventBus.emit('connector.calendar_conflict', {
            spaceId: ctx.activeSpace,
            botId: ctx.bot.id,
            conflicts,
          });
        }
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'connector:calendar:check_conflicts',
          outcome: 'allowed',
          riskTier: 0,
          reason: `Checked calendar conflicts (${conflicts.length} conflict(s), attenuated=${hasFreeBusyAttenuation}).`,
          metadata: { conflictCount: conflicts.length, appliedAttenuations },
        });
        return {
          connectorId: 'calendar',
          toolName,
          outcome: 'allowed',
          riskTier: 0,
          attenuated: hasFreeBusyAttenuation,
          appliedAttenuations,
          reason: `Found ${conflicts.length} overlapping window(s)${hasFreeBusyAttenuation ? ' (freebusy_only enforced)' : ''}.`,
          data: { events: attenuatedEvents, conflicts },
          auditId: audit.id,
        };
      }

      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'connector:calendar:list_events',
        outcome: 'allowed',
        riskTier: 0,
        reason: `Listed ${attenuatedEvents.length} calendar event(s) (attenuated=${hasFreeBusyAttenuation}).`,
        metadata: { count: attenuatedEvents.length, appliedAttenuations },
      });

      return {
        connectorId: 'calendar',
        toolName,
        outcome: 'allowed',
        riskTier: 0,
        attenuated: hasFreeBusyAttenuation,
        appliedAttenuations,
        reason: hasFreeBusyAttenuation
          ? 'Returned attenuated free/busy availability (titles, descriptions, locations, and attendees stripped).'
          : 'Returned calendar events.',
        data: { events: attenuatedEvents },
        auditId: audit.id,
      };
    }

    if (toolName === 'create_event') {
      const attendees = Array.isArray(args.attendees) ? args.attendees.map(String) : [];
      const hasExternal = attendees.some((a) => a.includes('@'));
      const riskTier: ActionRiskTier = hasExternal ? 2 : 1;
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'create_event',
        riskTier,
        connector: botConnector.connector,
      });

      if (decision.requiresApproval) {
        const { item, auditEntry } = this.createNeedsYouForConnector(ctx, {
          title: `Approve Calendar Event: ${String(args.title ?? 'New Event')}`,
          question: `Approve creating calendar event "${String(args.title ?? 'New Event')}"?`,
          details: decision.reason,
          riskTier,
          target: decision.approvalTarget ?? 'parents:either',
        });
        return {
          connectorId: 'calendar',
          toolName,
          outcome: 'pending_approval',
          riskTier,
          attenuated: hasFreeBusyAttenuation,
          appliedAttenuations: hasFreeBusyAttenuation ? ['freebusy_only'] : [],
          reason: decision.reason,
          approvalItem: item,
          auditId: auditEntry.id,
        };
      }

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'connector:calendar:create_event',
          outcome: 'denied',
          riskTier,
          reason: decision.reason,
        });
        return {
          connectorId: 'calendar',
          toolName,
          outcome: 'denied',
          riskTier,
          attenuated: false,
          appliedAttenuations: [],
          reason: decision.reason,
          auditId: audit.id,
        };
      }

      const created: CalendarEventRecord = {
        id: `cal_${crypto.randomUUID().slice(0, 8)}`,
        calendar: 'family',
        start: String(args.start ?? new Date().toISOString()),
        end: String(args.end ?? new Date(Date.now() + 3_600_000).toISOString()),
        title: String(args.title ?? 'Family Event'),
        summary: String(args.title ?? 'Family Event'),
        description: typeof args.description === 'string' ? args.description : '',
        location: typeof args.location === 'string' ? args.location : '',
        attendees,
        status: 'confirmed',
      };
      this.mockCalendarEvents.push(created);

      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'connector:calendar:create_event',
        outcome: 'allowed',
        riskTier: 1,
        reason: `Created family calendar event "${created.title}".`,
        metadata: { eventId: created.id },
      });

      return {
        connectorId: 'calendar',
        toolName,
        outcome: 'allowed',
        riskTier: 1,
        attenuated: false,
        appliedAttenuations: [],
        reason: `Created family calendar event "${created.title}".`,
        data: { event: created },
        auditId: audit.id,
      };
    }

    throw new Error(`Unsupported calendar tool "${toolName}".`);
  }

  private async invokeHomeAssistant(
    ctx: AccessContext,
    botConnector: ConnectorScope,
    toolName: string,
    args: Record<string, unknown>,
    options?: { verifiedWithPin?: boolean; emitEvents?: boolean }
  ): Promise<ConnectorInvocationResult> {
    if (toolName === 'get_states') {
      const states = await this.fetchHomeAssistantStates(
        typeof args.domain === 'string' ? args.domain : undefined,
        typeof args.entity_id === 'string' ? args.entity_id : undefined
      );
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'connector:home-assistant:get_states',
        outcome: 'allowed',
        riskTier: 0,
        reason: `Read ${states.length} Home Assistant entity state(s).`,
      });
      return {
        connectorId: 'home-assistant',
        toolName,
        outcome: 'allowed',
        riskTier: 0,
        attenuated: false,
        appliedAttenuations: [],
        reason: `Returned ${states.length} Home Assistant state(s).`,
        data: { states },
        auditId: audit.id,
      };
    }

    // Parse domain/service from either `<domain>.<service>` toolName or `call_service` args
    let domain = typeof args.domain === 'string' ? args.domain : '';
    let service = typeof args.service === 'string' ? args.service : '';
    const entityId = typeof args.entity_id === 'string' ? args.entity_id : '';

    if (toolName !== 'call_service' && toolName.includes('.')) {
      const [d, s] = toolName.split('.', 2);
      domain = domain || d || '';
      service = service || s || '';
    }
    if (!domain && entityId.includes('.')) {
      domain = entityId.split('.', 1)[0] ?? '';
    }

    if (!domain || !service) {
      throw new Error(
        `Home Assistant invocation requires domain and service (e.g. "light.turn_on" or "lock.unlock").`
      );
    }

    const actionKey = `${domain}.${service}`;
    if (botConnector.denied_actions.includes(actionKey)) {
      const reason = `Action "${actionKey}" is explicitly denied by bot "${ctx.bot.id}" manifest.`;
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: `connector:home-assistant:${actionKey}`,
        outcome: 'denied',
        riskTier: 3,
        reason,
        metadata: { entityId },
      });
      return {
        connectorId: 'home-assistant',
        toolName,
        outcome: 'denied',
        riskTier: 3,
        attenuated: false,
        appliedAttenuations: [],
        reason,
        auditId: audit.id,
      };
    }

    const isCriticalDomain = domain === 'lock' || domain === 'alarm_control_panel';
    const riskTier: ActionRiskTier = isCriticalDomain ? 3 : 1;
    const appliedAttenuations = isCriticalDomain ? ['tier3_parents_only'] : [];

    // Check non-critical domain scopes if defined
    if (!isCriticalDomain && botConnector.scopes.length > 0) {
      const expectedScope = `${domain === 'light' ? 'lights' : domain}:control`;
      const hasScope =
        botConnector.scopes.includes(expectedScope) ||
        botConnector.scopes.includes(`${domain}:control`) ||
        botConnector.scopes.includes('*');
      if (!hasScope && domain !== 'light' && domain !== 'climate') {
        const reason = `Bot "${ctx.bot.id}" lacks scope for domain "${domain}".`;
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: `connector:home-assistant:${actionKey}`,
          outcome: 'denied',
          riskTier: 2,
          reason,
        });
        return {
          connectorId: 'home-assistant',
          toolName,
          outcome: 'denied',
          riskTier: 2,
          attenuated: false,
          appliedAttenuations: [],
          reason,
          auditId: audit.id,
        };
      }
    }

    const decision = evaluateActionTier({
      member: ctx.member,
      bot: ctx.bot,
      activeSpace: ctx.activeSpace,
      actionName: actionKey,
      riskTier,
      connector: botConnector.connector,
      verifiedWithPin: Boolean(options?.verifiedWithPin),
    });

    if (decision.requiresApproval) {
      const { item, auditEntry } = this.createNeedsYouForConnector(ctx, {
        title: `Tier 3 Confirmation: ${actionKey}${entityId ? ` (${entityId})` : ''}`,
        question: `Authorize critical smart-home action "${actionKey}"${entityId ? ` on ${entityId}` : ''}?`,
        details: decision.reason,
        riskTier,
        target: decision.approvalTarget ?? 'parents:either',
      });

      if (options?.emitEvents !== false && this.eventBus) {
        await this.eventBus.emit('connector.home_alert', {
          spaceId: ctx.activeSpace,
          botId: ctx.bot.id,
          entityId: entityId || `${domain}.unknown`,
          action: actionKey,
          severity: 'warning',
          message: `Tier 3 confirmation required for ${actionKey}`,
        });
      }

      return {
        connectorId: 'home-assistant',
        toolName,
        outcome: 'pending_approval',
        riskTier,
        attenuated: isCriticalDomain,
        appliedAttenuations,
        reason: decision.reason,
        approvalItem: item,
        auditId: auditEntry.id,
      };
    }

    if (!decision.allowed) {
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: `connector:home-assistant:${actionKey}`,
        outcome: 'denied',
        riskTier,
        reason: decision.reason,
        metadata: { entityId },
      });
      return {
        connectorId: 'home-assistant',
        toolName,
        outcome: 'denied',
        riskTier,
        attenuated: isCriticalDomain,
        appliedAttenuations,
        reason: decision.reason,
        auditId: audit.id,
      };
    }

    // Execute live HA REST call if configured with token, otherwise update local mock state
    const updatedState = await this.executeHomeAssistantService(
      domain,
      service,
      entityId || `${domain}.default`,
      args
    );

    if (isCriticalDomain && options?.emitEvents !== false && this.eventBus) {
      await this.eventBus.emit('connector.home_alert', {
        spaceId: ctx.activeSpace,
        botId: ctx.bot.id,
        entityId: updatedState.entity_id,
        action: actionKey,
        severity: 'critical',
        message: `Executed PIN-verified ${actionKey} on ${updatedState.entity_id}`,
      });
    }

    const audit = this.repository.recordAudit({
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      spaceId: ctx.activeSpace,
      action: `connector:home-assistant:${actionKey}`,
      outcome: 'allowed',
      riskTier,
      reason: `Executed Home Assistant ${actionKey} on ${updatedState.entity_id}.`,
      metadata: { entityId: updatedState.entity_id, state: updatedState.state },
    });

    return {
      connectorId: 'home-assistant',
      toolName,
      outcome: 'allowed',
      riskTier,
      attenuated: isCriticalDomain,
      appliedAttenuations,
      reason: `Executed ${actionKey} on ${updatedState.entity_id}.`,
      data: { entity: updatedState },
      auditId: audit.id,
    };
  }

  private async invokeLocalInbox(
    ctx: AccessContext,
    toolName: string,
    _options?: { emitEvents?: boolean }
  ): Promise<ConnectorInvocationResult> {
    if (!this.folderWatcher) {
      throw new Error('LocalFolderWatcher is not attached to ConnectorGateway.');
    }

    if (toolName === 'status') {
      const status = this.folderWatcher.getStatus();
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'connector:local-inbox:status',
        outcome: 'allowed',
        riskTier: 0,
        reason: 'Checked local inbox folder watcher status.',
      });
      return {
        connectorId: 'local-inbox',
        toolName,
        outcome: 'allowed',
        riskTier: 0,
        attenuated: false,
        appliedAttenuations: [],
        reason: 'Returned folder watcher status.',
        data: status,
        auditId: audit.id,
      };
    }

    if (toolName === 'scan_now') {
      if (ctx.member.role !== 'parent') {
        const reason = 'Local inbox ingestion is restricted to parents.';
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'connector:local-inbox:scan_now',
          outcome: 'denied',
          riskTier: 2,
          reason,
        });
        return {
          connectorId: 'local-inbox',
          toolName,
          outcome: 'denied',
          riskTier: 2,
          attenuated: true,
          appliedAttenuations: ['parents_only'],
          reason,
          auditId: audit.id,
        };
      }

      const scan = await this.folderWatcher.scanNow(ctx.member);
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'connector:local-inbox:scan_now',
        outcome: 'allowed',
        riskTier: 1,
        reason: `Scanned watched folder: ${scan.ingested} ingested, ${scan.skipped} skipped.`,
      });
      return {
        connectorId: 'local-inbox',
        toolName,
        outcome: 'allowed',
        riskTier: 1,
        attenuated: false,
        appliedAttenuations: [],
        reason: `Ingested ${scan.ingested} file(s), skipped ${scan.skipped} duplicate(s).`,
        data: scan,
        auditId: audit.id,
      };
    }

    throw new Error(`Unsupported local-inbox tool "${toolName}".`);
  }

  private async fetchCalendarEvents(
    args: Record<string, unknown>
  ): Promise<CalendarEventRecord[]> {
    const cfg = this.getStoredConfig('calendar');
    if (cfg?.enabled && cfg.baseUrl && cfg.apiToken) {
      try {
        const isGoogle = cfg.baseUrl.includes('googleapis.com');
        const endpoint = isGoogle
          ? `${cfg.baseUrl.replace(/\/+$/, '')}/calendars/primary/events?singleEvents=true`
          : cfg.baseUrl;
        const res = await this.fetchImpl(endpoint, {
          headers: {
            authorization: `Bearer ${cfg.apiToken}`,
            accept: 'application/json',
          },
        });
        if (res.ok) {
          const data = (await res.json()) as {
            items?: Array<Record<string, unknown>>;
            events?: CalendarEventRecord[];
          };
          if (Array.isArray(data.events)) {
            return data.events;
          }
          if (Array.isArray(data.items)) {
            return data.items.map((item, idx) => ({
              id: String(item.id ?? `gcal_${idx}`),
              calendar: 'work',
              start: String(
                (item.start as { dateTime?: string; date?: string } | undefined)?.dateTime ??
                  (item.start as { date?: string } | undefined)?.date ??
                  ''
              ),
              end: String(
                (item.end as { dateTime?: string; date?: string } | undefined)?.dateTime ??
                  (item.end as { date?: string } | undefined)?.date ??
                  ''
              ),
              title: typeof item.summary === 'string' ? item.summary : undefined,
              summary: typeof item.summary === 'string' ? item.summary : undefined,
              description: typeof item.description === 'string' ? item.description : undefined,
              location: typeof item.location === 'string' ? item.location : undefined,
              attendees: Array.isArray(item.attendees)
                ? item.attendees.map((a) => String((a as { email?: string }).email ?? a))
                : undefined,
              status: 'busy',
            }));
          }
        }
      } catch {
        // Fall through to deterministic mock events when live network is unreachable
      }
    }

    const filterCalendar = typeof args.calendar === 'string' ? args.calendar : undefined;
    return this.mockCalendarEvents.filter(
      (evt) => !filterCalendar || evt.calendar === filterCalendar
    );
  }

  private detectCalendarConflicts(
    events: Array<{ start: string; end: string; calendar?: string }>
  ): Array<{ first: unknown; second: unknown; overlapStart: string; overlapEnd: string }> {
    const conflicts: Array<{
      first: unknown;
      second: unknown;
      overlapStart: string;
      overlapEnd: string;
    }> = [];
    for (let i = 0; i < events.length; i += 1) {
      for (let j = i + 1; j < events.length; j += 1) {
        const a = events[i]!;
        const b = events[j]!;
        const aStart = Date.parse(a.start);
        const aEnd = Date.parse(a.end);
        const bStart = Date.parse(b.start);
        const bEnd = Date.parse(b.end);
        if (
          Number.isFinite(aStart) &&
          Number.isFinite(aEnd) &&
          Number.isFinite(bStart) &&
          Number.isFinite(bEnd) &&
          aStart < bEnd &&
          bStart < aEnd
        ) {
          conflicts.push({
            first: a,
            second: b,
            overlapStart: new Date(Math.max(aStart, bStart)).toISOString(),
            overlapEnd: new Date(Math.min(aEnd, bEnd)).toISOString(),
          });
        }
      }
    }
    return conflicts;
  }

  private async fetchHomeAssistantStates(
    domainFilter?: string,
    entityFilter?: string
  ): Promise<HomeAssistantEntityState[]> {
    const cfg = this.getStoredConfig('home-assistant');
    let states = this.mockHomeStates;

    if (cfg?.enabled && cfg.baseUrl && cfg.apiToken) {
      try {
        const res = await this.fetchImpl(`${cfg.baseUrl.replace(/\/+$/, '')}/api/states`, {
          headers: {
            authorization: `Bearer ${cfg.apiToken}`,
            accept: 'application/json',
          },
        });
        if (res.ok) {
          const parsed = (await res.json()) as HomeAssistantEntityState[];
          if (Array.isArray(parsed)) {
            states = parsed;
          }
        }
      } catch {
        // Fall back to deterministic mock states when HA host is offline
      }
    }

    return states.filter((s) => {
      if (entityFilter && s.entity_id !== entityFilter) return false;
      if (domainFilter && !s.entity_id.startsWith(`${domainFilter}.`)) return false;
      return true;
    });
  }

  private async executeHomeAssistantService(
    domain: string,
    service: string,
    entityId: string,
    args: Record<string, unknown>
  ): Promise<HomeAssistantEntityState> {
    const cfg = this.getStoredConfig('home-assistant');
    if (cfg?.enabled && cfg.baseUrl && cfg.apiToken) {
      try {
        const res = await this.fetchImpl(
          `${cfg.baseUrl.replace(/\/+$/, '')}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${cfg.apiToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              entity_id: entityId,
              ...(typeof args.data === 'object' && args.data ? (args.data as Record<string, unknown>) : {}),
            }),
          }
        );
        if (res.ok) {
          const updated = (await res.json()) as HomeAssistantEntityState[];
          if (Array.isArray(updated) && updated[0]) {
            return updated[0];
          }
        }
      } catch {
        // Fall through to deterministic state update
      }
    }

    let existing = this.mockHomeStates.find((s) => s.entity_id === entityId);
    if (!existing) {
      existing = {
        entity_id: entityId,
        state: 'unknown',
        attributes: {},
      };
      this.mockHomeStates.push(existing);
    }

    if (service === 'turn_on') existing.state = 'on';
    else if (service === 'turn_off') existing.state = 'off';
    else if (service === 'lock') existing.state = 'locked';
    else if (service === 'unlock') existing.state = 'unlocked';
    else if (service === 'alarm_disarm') existing.state = 'disarmed';
    else if (service === 'alarm_arm_home') existing.state = 'armed_home';
    else if (service === 'set_temperature') {
      const temp = Number((args.data as Record<string, unknown> | undefined)?.temperature ?? args.temperature ?? 70);
      existing.attributes.temperature = temp;
    } else {
      existing.state = service;
    }

    existing.last_changed = new Date().toISOString();
    return { ...existing, attributes: { ...existing.attributes } };
  }

  private createNeedsYouForConnector(
    ctx: AccessContext,
    spec: {
      title: string;
      question: string;
      details: string;
      riskTier: ActionRiskTier;
      target: NeedsYouAsk['target'];
    }
  ): { item: HouseholdItem; auditEntry: { id: string } } {
    const ask: NeedsYouAsk = {
      id: `ask_${crypto.randomUUID().slice(0, 8)}`,
      question: spec.question,
      details: spec.details,
      target: spec.target,
      riskTier: spec.riskTier,
      options: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'deny', label: 'Deny', style: 'danger' },
      ],
      approvals: [],
    };

    const { item, auditEntry } = this.repository.createItemWithAudit(ctx, {
      title: spec.title,
      summary: spec.details,
      status: 'needs_you',
      priority: spec.riskTier >= 3 ? 'urgent' : 'high',
      needsYou: ask,
    });

    this.eventSink?.emitSpaceEvent({
      type: 'item.needs_you',
      spaceId: item.spaceId,
      payload: { item, ask, auditId: auditEntry.id },
    });

    return { item, auditEntry };
  }

  private findBotConnectorScope(
    bot: BotManifest,
    connectorId: ConnectorId
  ): ConnectorScope | undefined {
    const aliases = CONNECTOR_ALIASES[connectorId];
    return bot.connectors.find((c) => aliases.includes(c.connector));
  }

  private getStoredConfig(connectorId: ConnectorId): StoredConnectorConfig | null {
    const raw = this.secretStore.getSecret(`connector:${connectorId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredConnectorConfig;
    } catch {
      return null;
    }
  }

  private toMaskedStatus(
    id: ConnectorId,
    cfg: StoredConnectorConfig | null
  ): MaskedConnectorStatus {
    const meta = CONNECTOR_META[id];
    const configured = Boolean(
      cfg &&
        (id === 'local-inbox'
          ? Boolean(cfg.watchDir)
          : Boolean(cfg.baseUrl && cfg.apiToken))
    );
    const watcherStatus = id === 'local-inbox' ? this.folderWatcher?.getStatus() : undefined;

    return {
      id,
      name: meta.name,
      description: meta.description,
      configured,
      enabled: cfg ? cfg.enabled : id !== 'local-inbox',
      mode: configured ? 'live' : 'mock',
      baseUrl: cfg?.baseUrl ?? meta.defaultBaseUrl,
      maskedToken: maskApiKey(cfg?.apiToken),
      watchDir: cfg?.watchDir ?? watcherStatus?.watchDir ?? null,
      targetSpaceId: cfg?.targetSpaceId ?? watcherStatus?.targetSpaceId ?? null,
      attenuationBadges: meta.defaultBadges,
      availableTools: meta.availableTools,
      updatedAt: cfg?.updatedAt ?? null,
    };
  }

  private requireParent(member: FamilyMember, action: string): void {
    if (member.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: member.id,
        action,
        outcome: 'denied',
        riskTier: 2,
        reason: `Connector management action "${action}" is restricted to parents.`,
      });
      throw new AccessDeniedError(
        `Connector management action "${action}" is restricted to parents.`,
        { actorMemberId: member.id }
      );
    }
  }
}
