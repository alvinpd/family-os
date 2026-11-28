import crypto from 'node:crypto';
import {
  canMemberAccessBot,
  computeEffectiveSpaces,
  resolveMemberPermittedSpaces,
  type AccessContext,
  type BotManifest,
  type FamilyMember,
  type HouseholdItem,
  type RealtimeEventType,
  type SpaceId,
  type Suggestion,
  type SuggestionSource,
  type SuggestionStatus,
} from '@family-os/shared';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import type { ConnectorGateway } from '../connectors/connector-gateway.js';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { EncryptedVault } from '../vault/encrypted-vault.js';

export interface LookAroundEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

interface SuggestionRow {
  id: string;
  space_id: SpaceId;
  bot_id: string;
  source: SuggestionSource;
  title: string;
  summary: string;
  rationale: string;
  priority: Suggestion['priority'];
  status: SuggestionStatus;
  promoted_item_id: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

/**
 * Strictly Read-Only Look-Around Runner.
 *
 * Sweeps space-scoped Items, Vault metadata/expiry dates, and attenuated Connector
 * calendar snapshots without ever invoking write tools, generating actionable
 * `suggestions` rows that can be 1-click promoted into `HouseholdItem`s or dismissed.
 */
export class LookAroundRunner {
  public readonly readOnlyMode = true;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly botLoader: BotWorkspaceLoader,
    private readonly vault?: EncryptedVault,
    private readonly connectorGateway?: ConnectorGateway,
    private readonly eventSink?: LookAroundEventSink
  ) {}

  listSuggestions(
    member: FamilyMember,
    options?: { spaceId?: SpaceId; status?: SuggestionStatus }
  ): Suggestion[] {
    let permitted = resolveMemberPermittedSpaces(member);
    if (options?.spaceId) {
      if (!permitted.includes(options.spaceId)) {
        throw new AccessDeniedError(
          `Member "${member.id}" (${member.role}) cannot access suggestions in "${options.spaceId}".`,
          { actorMemberId: member.id, spaceId: options.spaceId }
        );
      }
      permitted = [options.spaceId];
    }

    if (permitted.length === 0) return [];
    const placeholders = permitted.map(() => '?').join(', ');
    let sql = `SELECT * FROM suggestions WHERE space_id IN (${placeholders})`;
    const params: Array<string> = [...permitted];

    if (options?.status) {
      sql += ' AND status = ?';
      params.push(options.status);
    }
    sql += ' ORDER BY created_at DESC';

    return this.db.all<SuggestionRow>(sql, params).map((r) => this.mapRow(r));
  }

  async runLookAround(
    member: FamilyMember,
    options?: { spaceId?: SpaceId; now?: Date }
  ): Promise<{ suggestions: Suggestion[]; created: number; readOnlyMode: true }> {
    const now = options?.now ?? new Date();
    const permitted = resolveMemberPermittedSpaces(member);
    let targetSpaces = permitted;

    if (options?.spaceId) {
      if (!permitted.includes(options.spaceId)) {
        throw new AccessDeniedError(
          `Look-Around blocked for member "${member.id}" on unpermitted space "${options.spaceId}".`,
          { actorMemberId: member.id, spaceId: options.spaceId }
        );
      }
      targetSpaces = [options.spaceId];
    }

    const allBots = this.botLoader.loadAllBots().map((ws) => ws.manifest);
    const createdSuggestions: Suggestion[] = [];

    for (const spaceId of targetSpaces) {
      const bot = this.pickReadOnlyBotForSpace(member, spaceId, allBots);
      if (!bot) continue;

      const ctx: AccessContext = { member, bot, activeSpace: spaceId };
      if (computeEffectiveSpaces(ctx).length === 0) continue;

      // 1. Sweep space-scoped Items (read-only)
      const items = this.repository.listItems(ctx);
      for (const item of items) {
        if (item.status === 'needs_you') {
          const s = this.createSuggestionIfNew({
            spaceId,
            botId: bot.id,
            source: 'items',
            title: `Pending approval: ${item.title}`,
            summary: item.needsYou?.question ?? item.summary,
            rationale: `Item "${item.title}" is waiting on ${item.needsYou?.target ?? 'review'}.`,
            priority: item.priority,
            metadata: { itemId: item.id, readOnlySweep: true },
          });
          if (s) createdSuggestions.push(s);
        }
      }

      // 2. Sweep space-scoped Vault metadata & expiry dates (read-only)
      if (this.vault) {
        const docs = this.vault.listDocuments(member, { spaceId, bot });
        for (const doc of docs) {
          const expiryRaw =
            typeof doc.metadata.expiryDate === 'string' ? doc.metadata.expiryDate : null;
          const isRenewalOrBill =
            Boolean(expiryRaw) ||
            doc.tags.some((t) =>
              ['expiry', 'renewal', 'warranty', 'invoice', 'tax', 'insurance'].includes(t)
            );

          if (!isRenewalOrBill) continue;

          let daysLabel = 'Review flagged document';
          let priority: Suggestion['priority'] = 'normal';
          if (expiryRaw) {
            const expiryMs = Date.parse(expiryRaw);
            if (Number.isFinite(expiryMs)) {
              const daysUntil = Math.ceil((expiryMs - now.getTime()) / 86_400_000);
              if (daysUntil > 180) continue;
              daysLabel =
                daysUntil < 0
                  ? `Expired ${Math.abs(daysUntil)} day(s) ago (${expiryRaw})`
                  : `Expires in ${daysUntil} day(s) (${expiryRaw})`;
              priority = daysUntil <= 14 ? 'high' : 'normal';
            }
          }

          const s = this.createSuggestionIfNew({
            spaceId,
            botId: bot.id,
            source: 'vault',
            title: `Vault Review: ${doc.filename}`,
            summary: `${daysLabel}${Array.isArray(doc.metadata.amounts) && doc.metadata.amounts.length > 0 ? ` · Amounts: ${(doc.metadata.amounts as string[]).join(', ')}` : ''}`,
            rationale: `Detected via read-only Vault metadata scan (tags: ${doc.tags.join(', ') || 'none'}).`,
            priority,
            metadata: {
              documentId: doc.id,
              expiryDate: expiryRaw,
              tags: doc.tags,
              readOnlySweep: true,
            },
          });
          if (s) createdSuggestions.push(s);
        }
      }

      // 3. Sweep attenuated calendar connector snapshots (read-only Tier 0)
      if (
        this.connectorGateway &&
        bot.connectors.some((c) =>
          ['calendar', 'family-calendar', 'google-calendar', 'caldav'].includes(c.connector)
        )
      ) {
        const calResult = await this.connectorGateway.invokeConnectorTool(
          ctx,
          'calendar',
          'check_conflicts',
          {},
          { emitEvents: false }
        );
        if (calResult.outcome === 'allowed' && calResult.data && typeof calResult.data === 'object') {
          const conflicts = (calResult.data as { conflicts?: Array<{ overlapStart?: string; overlapEnd?: string }> })
            .conflicts;
          if (Array.isArray(conflicts) && conflicts.length > 0) {
            const first = conflicts[0]!;
            const s = this.createSuggestionIfNew({
              spaceId,
              botId: bot.id,
              source: 'calendar',
              title: `Resolve ${conflicts.length} Calendar Overlap Window(s)`,
              summary: `Busy conflict detected between ${first.overlapStart ?? 'upcoming'} and ${first.overlapEnd ?? 'window'} (free/busy attenuated).`,
              rationale:
                'Flagged by read-only Look-Around without accessing work calendar titles or attendees.',
              priority: 'high',
              metadata: {
                conflictCount: conflicts.length,
                attenuated: calResult.attenuated,
                readOnlySweep: true,
              },
            });
            if (s) createdSuggestions.push(s);
          }
        }
      }

      this.repository.recordAudit({
        actorMemberId: member.id,
        botId: bot.id,
        spaceId,
        action: 'look_around:run',
        outcome: 'allowed',
        riskTier: 0,
        reason: `Read-only Look-Around sweep completed in "${spaceId}".`,
        metadata: { readOnlyMode: true },
      });

      const createdInSpace = createdSuggestions.filter((s) => s.spaceId === spaceId);
      if (createdInSpace.length > 0) {
        this.eventSink?.emitSpaceEvent({
          type: 'suggestion.updated',
          spaceId,
          payload: { action: 'generated', suggestions: createdInSpace },
        });
      }
    }

    return {
      suggestions: this.listSuggestions(member, {
        spaceId: options?.spaceId,
        status: 'open',
      }),
      created: createdSuggestions.length,
      readOnlyMode: true,
    };
  }

  promoteSuggestion(
    member: FamilyMember,
    suggestionId: string
  ): { suggestion: Suggestion; item: HouseholdItem } {
    if (member.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profiles cannot promote suggestions into items.', {
        actorMemberId: member.id,
      });
    }

    const row = this.db.get<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [
      suggestionId,
    ]);
    if (!row) {
      throw new NotFoundError(`Suggestion "${suggestionId}" not found.`);
    }

    const permitted = resolveMemberPermittedSpaces(member);
    if (!permitted.includes(row.space_id)) {
      throw new AccessDeniedError(
        `Member "${member.id}" (${member.role}) cannot promote suggestion "${suggestionId}" in "${row.space_id}".`,
        { actorMemberId: member.id, spaceId: row.space_id }
      );
    }

    const allBots = this.botLoader.loadAllBots().map((ws) => ws.manifest);
    const bot =
      allBots.find(
        (b) =>
          b.id === row.bot_id &&
          computeEffectiveSpaces({ member, bot: b, activeSpace: row.space_id }).length > 0
      ) ?? this.pickReadOnlyBotForSpace(member, row.space_id, allBots);

    if (!bot) {
      throw new AccessDeniedError(
        `No accessible bot available to promote suggestion in "${row.space_id}".`,
        { actorMemberId: member.id, spaceId: row.space_id }
      );
    }

    const ctx: AccessContext = { member, bot, activeSpace: row.space_id };
    if (row.status === 'promoted' && row.promoted_item_id) {
      const existingItem = this.repository.getItem(ctx, row.promoted_item_id);
      if (existingItem) {
        return { suggestion: this.mapRow(row), item: existingItem };
      }
    }

    const summary = row.rationale
      ? `${row.summary}\n\nLook-Around Rationale: ${row.rationale}`
      : row.summary;
    const { item, auditEntry } = this.repository.createItemWithAudit(ctx, {
      title: row.title,
      summary,
      priority: row.priority,
      status: 'in_progress',
    });

    const now = new Date().toISOString();
    this.db.run(
      `UPDATE suggestions SET status = 'promoted', promoted_item_id = ?, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [item.id, now, suggestionId, row.space_id]
    );

    const updated = this.mapRow(
      this.db.get<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [suggestionId])!
    );

    this.eventSink?.emitSpaceEvent({
      type: 'item.updated',
      spaceId: item.spaceId,
      payload: { action: 'created', item, auditId: auditEntry.id },
    });
    this.eventSink?.emitSpaceEvent({
      type: 'suggestion.updated',
      spaceId: updated.spaceId,
      payload: { action: 'promoted', suggestion: updated, item },
    });

    return { suggestion: updated, item };
  }

  dismissSuggestion(member: FamilyMember, suggestionId: string): Suggestion {
    if (member.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profiles cannot dismiss suggestions.', {
        actorMemberId: member.id,
      });
    }

    const row = this.db.get<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [
      suggestionId,
    ]);
    if (!row) {
      throw new NotFoundError(`Suggestion "${suggestionId}" not found.`);
    }

    const permitted = resolveMemberPermittedSpaces(member);
    if (!permitted.includes(row.space_id)) {
      throw new AccessDeniedError(
        `Member "${member.id}" (${member.role}) cannot dismiss suggestion "${suggestionId}" in "${row.space_id}".`,
        { actorMemberId: member.id, spaceId: row.space_id }
      );
    }

    const now = new Date().toISOString();
    this.db.run(
      `UPDATE suggestions SET status = 'dismissed', updated_at = ? WHERE id = ? AND space_id = ?`,
      [now, suggestionId, row.space_id]
    );

    const updated = this.mapRow(
      this.db.get<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [suggestionId])!
    );

    this.eventSink?.emitSpaceEvent({
      type: 'suggestion.updated',
      spaceId: updated.spaceId,
      payload: { action: 'dismissed', suggestion: updated },
    });

    return updated;
  }

  private createSuggestionIfNew(input: {
    spaceId: SpaceId;
    botId: string;
    source: SuggestionSource;
    title: string;
    summary: string;
    rationale: string;
    priority: Suggestion['priority'];
    metadata: Record<string, unknown>;
  }): Suggestion | null {
    const existing = this.db.get<{ id: string }>(
      `SELECT id FROM suggestions WHERE space_id = ? AND title = ? AND status = 'open' LIMIT 1`,
      [input.spaceId, input.title]
    );
    if (existing) return null;

    const id = `sug_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO suggestions (
        id, space_id, bot_id, source, title, summary, rationale, priority,
        status, promoted_item_id, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?)`,
      [
        id,
        input.spaceId,
        input.botId,
        input.source,
        input.title,
        input.summary,
        input.rationale,
        input.priority,
        JSON.stringify(input.metadata),
        now,
        now,
      ]
    );

    return this.mapRow(
      this.db.get<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [id])!
    );
  }

  private pickReadOnlyBotForSpace(
    member: FamilyMember,
    spaceId: SpaceId,
    allBots: BotManifest[]
  ): BotManifest | undefined {
    const preferredOrder =
      spaceId === 'family:parents'
        ? ['household-cfo']
        : spaceId === 'kids:study'
          ? ['tutor']
          : ['scheduler', 'home-ops', 'home-chef'];

    for (const botId of preferredOrder) {
      const bot = allBots.find((b) => b.id === botId);
      if (
        bot &&
        canMemberAccessBot(member, bot).allowed &&
        computeEffectiveSpaces({ member, bot, activeSpace: spaceId }).length > 0
      ) {
        return bot;
      }
    }

    return allBots.find(
      (b) =>
        canMemberAccessBot(member, b).allowed &&
        computeEffectiveSpaces({ member, bot: b, activeSpace: spaceId }).length > 0
    );
  }

  private mapRow(row: SuggestionRow): Suggestion {
    return {
      id: row.id,
      spaceId: row.space_id,
      botId: row.bot_id,
      source: row.source,
      title: row.title,
      summary: row.summary,
      rationale: row.rationale,
      priority: row.priority,
      status: row.status,
      promotedItemId: row.promoted_item_id,
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
