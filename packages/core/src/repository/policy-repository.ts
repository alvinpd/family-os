import crypto from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_MEMBERS,
  DEFAULT_SPACES,
  canHandoffOnBehalfOf,
  canMemberApproveAsk,
  computeEffectiveSpaces,
  isNeedsYouAskResolved,
  resolveMemberPermittedSpaces,
  type AccessContext,
  type ActionRiskTier,
  type Artifact,
  type ArtifactContent,
  type ArtifactItemInput,
  type ArtifactKind,
  type AuditLogEntry,
  type BotManifest,
  type BotUsageSummary,
  type CalendarEvent,
  type CalendarEventCategory,
  type CalendarEventSource,
  type ChatMessage,
  type ChecklistItem,
  type FamilyMember,
  type HouseholdItem,
  type InterBotEnvelope,
  type ItemComment,
  type ItemStatus,
  type JobRecord,
  type LlmProviderName,
  type MemoryEntry,
  type NeedsYouAsk,
  type PolicyDecision,
  type Space,
  type SpaceId,
  type UsageLogEntry,
  type UsageSummaryResponse,
} from '@family-os/shared';
import type { SqliteAdapter } from '../db/sqlite.js';

export class AccessDeniedError extends Error {
  public readonly statusCode = 403;
  public readonly actorMemberId: string;
  public readonly botId?: string;
  public readonly spaceId?: SpaceId;

  constructor(
    message: string,
    details: { actorMemberId: string; botId?: string; spaceId?: SpaceId }
  ) {
    super(message);
    this.name = 'AccessDeniedError';
    this.actorMemberId = details.actorMemberId;
    this.botId = details.botId;
    this.spaceId = details.spaceId;
  }
}

export class NotFoundError extends Error {
  public readonly statusCode = 404;

  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export interface CreateItemInput {
  title: string;
  summary?: string;
  status?: ItemStatus;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  assignedMemberId?: string | null;
  needsYou?: NeedsYouAsk | null;
}

export interface CreateMemoryInput {
  title: string;
  content: string;
  tags?: string[];
}

export interface CreateMessageInput {
  senderType: 'member' | 'bot' | 'system';
  senderId: string;
  content: string;
  createdAt?: string;
}

export interface CreateArtifactInput {
  kind: ArtifactKind;
  title: string;
  ownerBotId?: string;
  content?: ArtifactContent;
  markdown?: string;
  updatedByBotId?: string | null;
}

export interface ArtifactItemPatch {
  checked?: boolean;
  text?: string;
  quantity?: string | null;
  category?: string | null;
}

export interface CreateCalendarEventInput {
  title: string;
  description?: string;
  location?: string;
  startAt: string;
  endAt: string;
  allDay?: boolean;
  memberIds?: string[];
  category?: CalendarEventCategory;
  source?: CalendarEventSource;
  attenuated?: boolean;
}

export interface UpdateCalendarEventPatch {
  spaceId?: SpaceId;
  title?: string;
  description?: string | null;
  location?: string | null;
  startAt?: string;
  endAt?: string;
  allDay?: boolean;
  memberIds?: string[];
  category?: CalendarEventCategory;
}

export interface CalendarEventFilter {
  from?: string;
  to?: string;
  memberId?: string;
  category?: CalendarEventCategory;
}

interface MemberRow {
  id: string;
  name: string;
  display_name: string;
  role: FamilyMember['role'];
  avatar_color: string;
  allowed_spaces_json: string;
  requires_pin: number;
  is_supervised: number;
  created_at: string;
}

interface SpaceRow {
  id: SpaceId;
  kind: Space['kind'];
  name: string;
  description: string;
  owner_member_id: string | null;
  allowed_roles_json: string;
  created_at: string;
}

interface ItemRow {
  id: string;
  title: string;
  summary: string;
  status: ItemStatus;
  space_id: SpaceId;
  bot_id: string;
  created_by_member_id: string;
  assigned_member_id: string | null;
  priority: HouseholdItem['priority'];
  needs_you_json: string | null;
  created_at: string;
  updated_at: string;
}

interface CommentRow {
  id: string;
  item_id: string;
  space_id: SpaceId;
  author_type: ItemComment['authorType'];
  author_id: string;
  body: string;
  created_at: string;
}

interface MessageRow {
  id: string;
  space_id: SpaceId;
  bot_id: string;
  sender_type: ChatMessage['senderType'];
  sender_id: string;
  content: string;
  created_at: string;
}

interface MemoryRow {
  id: string;
  space_id: SpaceId;
  bot_id: string;
  created_by_member_id: string;
  title: string;
  content: string;
  tags_json: string;
  created_at: string;
  updated_at: string;
}

interface AuditRow {
  id: string;
  timestamp: string;
  actor_member_id: string;
  bot_id: string | null;
  space_id: SpaceId | null;
  action: string;
  outcome: AuditLogEntry['outcome'];
  risk_tier: ActionRiskTier;
  reason: string;
  metadata_json: string;
}

interface JobRow {
  id: string;
  space_id: SpaceId;
  bot_id: string;
  job_type: string;
  status: JobRecord['status'];
  run_at: string;
  payload_json: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface ArtifactRow {
  id: string;
  space_id: SpaceId;
  kind: ArtifactKind;
  title: string;
  owner_bot_id: string;
  content_json: string;
  version: number;
  updated_by_member_id: string;
  updated_by_bot_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CalendarEventRow {
  id: string;
  space_id: SpaceId;
  title: string;
  description: string | null;
  location: string | null;
  start_at: string;
  end_at: string;
  all_day: number;
  member_ids_json: string;
  category: CalendarEventCategory;
  source: CalendarEventSource;
  attenuated: number;
  created_by_member_id: string;
  created_by_bot_id: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Space-Scoped Policy Repository.
 *
 * Every space-scoped query MUST accept an `AccessContext` (`{ member, bot, activeSpace }`),
 * compute `EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace`,
 * reject empty sets with `AccessDeniedError` + audit log, and ALWAYS bind
 * `WHERE space_id IN (...)` to SQLite so cross-space data leakage is structurally impossible.
 */
export class PolicyRepository {
  constructor(private readonly db: SqliteAdapter) {}

  /**
   * Seeds default household members and spaces idempotently.
   */
  seedDefaults(
    members: FamilyMember[] = DEFAULT_MEMBERS,
    spaces: Space[] = DEFAULT_SPACES
  ): void {
    const now = new Date().toISOString();

    for (const space of spaces) {
      this.db.run(
        `INSERT OR IGNORE INTO spaces (id, kind, name, description, owner_member_id, allowed_roles_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          space.id,
          space.kind,
          space.name,
          space.description,
          space.ownerMemberId ?? null,
          JSON.stringify(space.allowedRoles),
          space.createdAt ?? now,
        ]
      );
    }

    for (const member of members) {
      this.db.run(
        `INSERT OR IGNORE INTO members (id, name, display_name, role, avatar_color, allowed_spaces_json, requires_pin, is_supervised, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          member.id,
          member.name,
          member.displayName,
          member.role,
          member.avatarColor,
          JSON.stringify(member.allowedSpaces),
          member.requiresPin ? 1 : 0,
          member.isSupervised ? 1 : 0,
          member.createdAt ?? now,
        ]
      );
    }
  }

  listMembers(): FamilyMember[] {
    const rows = this.db.all<MemberRow>('SELECT * FROM members ORDER BY rowid ASC');
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      role: row.role,
      avatarColor: row.avatar_color,
      allowedSpaces: JSON.parse(row.allowed_spaces_json) as SpaceId[],
      requiresPin: row.requires_pin === 1,
      isSupervised: row.is_supervised === 1,
      createdAt: row.created_at,
    }));
  }

  getMember(memberId: string): FamilyMember | undefined {
    const row = this.db.get<MemberRow>('SELECT * FROM members WHERE id = ?', [memberId]);
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      role: row.role,
      avatarColor: row.avatar_color,
      allowedSpaces: JSON.parse(row.allowed_spaces_json) as SpaceId[],
      requiresPin: row.requires_pin === 1,
      isSupervised: row.is_supervised === 1,
      createdAt: row.created_at,
    };
  }

  listSpaces(): Space[] {
    const rows = this.db.all<SpaceRow>('SELECT * FROM spaces ORDER BY rowid ASC');
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      description: row.description,
      ownerMemberId: row.owner_member_id,
      allowedRoles: JSON.parse(row.allowed_roles_json) as Space['allowedRoles'],
      createdAt: row.created_at,
    }));
  }

  /**
   * Core gate: computes EffectiveSpaces and enforces non-empty access.
   */
  private requireEffectiveSpaces(ctx: AccessContext, action: string): SpaceId[] {
    const effective = computeEffectiveSpaces(ctx);
    if (effective.length === 0) {
      const reason = `Zero-leakage ACL blocked "${action}" for member="${ctx.member.id}" (${ctx.member.role}) on bot="${ctx.bot.id}" in space="${ctx.activeSpace}".`;
      this.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action,
        outcome: 'denied',
        riskTier: 0,
        reason,
      });
      throw new AccessDeniedError(reason, {
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
      });
    }
    return effective;
  }

  private buildInClause(spaces: SpaceId[]): { placeholders: string; params: SQLInputValue[] } {
    return {
      placeholders: spaces.map(() => '?').join(', '),
      params: [...spaces],
    };
  }

  // ---------------------------------------------------------------------------
  // Household Items & Needs You Approvals (strictly space-scoped)
  // ---------------------------------------------------------------------------

  listItems(ctx: AccessContext, filter?: { status?: ItemStatus }): HouseholdItem[] {
    const effective = this.requireEffectiveSpaces(ctx, 'items:list');
    const { placeholders, params } = this.buildInClause(effective);

    let sql = `SELECT * FROM items WHERE space_id IN (${placeholders})`;
    const queryParams: SQLInputValue[] = [...params];

    if (filter?.status) {
      sql += ' AND status = ?';
      queryParams.push(filter.status);
    }
    sql += ' ORDER BY updated_at DESC';

    return this.db.all<ItemRow>(sql, queryParams).map(this.mapItemRow);
  }

  getItem(ctx: AccessContext, itemId: string): HouseholdItem | null {
    const effective = this.requireEffectiveSpaces(ctx, 'items:get');
    const { placeholders, params } = this.buildInClause(effective);

    const row = this.db.get<ItemRow>(
      `SELECT * FROM items WHERE id = ? AND space_id IN (${placeholders})`,
      [itemId, ...params]
    );
    return row ? this.mapItemRow(row) : null;
  }

  createItem(ctx: AccessContext, input: CreateItemInput): HouseholdItem {
    return this.createItemWithAudit(ctx, input).item;
  }

  createItemWithAudit(
    ctx: AccessContext,
    input: CreateItemInput
  ): { item: HouseholdItem; auditEntry: AuditLogEntry } {
    const effective = this.requireEffectiveSpaces(ctx, 'items:create');
    const targetSpace = effective[0]!;
    const now = new Date().toISOString();
    const id = `item_${crypto.randomUUID().slice(0, 8)}`;
    const status: ItemStatus = input.needsYou ? 'needs_you' : (input.status ?? 'in_progress');

    this.db.run(
      `INSERT INTO items (id, title, summary, status, space_id, bot_id, created_by_member_id, assigned_member_id, priority, needs_you_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.title,
        input.summary ?? '',
        status,
        targetSpace,
        ctx.bot.id,
        ctx.member.id,
        input.assignedMemberId ?? null,
        input.priority ?? 'normal',
        input.needsYou ? JSON.stringify(input.needsYou) : null,
        now,
        now,
      ]
    );

    const metadata: Record<string, unknown> = { itemId: id };
    if (!input.needsYou) {
      metadata.undo = {
        kind: 'delete_item',
        itemId: id,
        spaceId: targetSpace,
      };
    }

    const auditEntry = this.recordAudit({
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      spaceId: targetSpace,
      action: 'items:create',
      outcome: input.needsYou ? 'pending_approval' : 'allowed',
      riskTier: input.needsYou?.riskTier ?? 1,
      reason: `Created item "${input.title}" (${status}).`,
      metadata,
    });

    return { item: this.getItem(ctx, id)!, auditEntry };
  }

  deleteItem(ctx: AccessContext, itemId: string): boolean {
    const effective = this.requireEffectiveSpaces(ctx, 'items:delete');
    const { placeholders, params } = this.buildInClause(effective);
    const result = this.db.run(
      `DELETE FROM items WHERE id = ? AND space_id IN (${placeholders})`,
      [itemId, ...params]
    );
    return Number(result.changes) > 0;
  }

  updateItemStatus(ctx: AccessContext, itemId: string, status: ItemStatus): HouseholdItem | null {
    const effective = this.requireEffectiveSpaces(ctx, 'items:update_status');
    const { placeholders, params } = this.buildInClause(effective);
    const now = new Date().toISOString();

    const result = this.db.run(
      `UPDATE items SET status = ?, updated_at = ? WHERE id = ? AND space_id IN (${placeholders})`,
      [status, now, itemId, ...params]
    );
    if (Number(result.changes) === 0) {
      return null;
    }

    return this.getItem(ctx, itemId);
  }

  resolveNeedsYouAsk(
    ctx: AccessContext,
    itemId: string,
    optionId: string,
    options?: { verifiedWithPin?: boolean }
  ): HouseholdItem {
    const effective = this.requireEffectiveSpaces(ctx, 'items:resolve_needs_you');
    const item = this.getItem(ctx, itemId);

    if (!item || !item.needsYou) {
      throw new AccessDeniedError(
        `Item "${itemId}" not found in EffectiveSpaces [${effective.join(', ')}] or has no active Needs You request.`,
        { actorMemberId: ctx.member.id, botId: ctx.bot.id, spaceId: ctx.activeSpace }
      );
    }

    const ask = item.needsYou;
    if (!ask.options.some((opt) => opt.id === optionId)) {
      throw new Error(`Invalid option "${optionId}" for NeedsYouAsk "${ask.id}".`);
    }

    const verifiedWithPin = options?.verifiedWithPin ?? false;
    const check = canMemberApproveAsk(ctx.member, ask, verifiedWithPin);
    if (!check.allowed) {
      this.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: item.spaceId,
        action: 'items:resolve_needs_you',
        outcome: 'denied',
        riskTier: ask.riskTier,
        reason: check.reason,
        metadata: { itemId, optionId },
      });
      throw new AccessDeniedError(check.reason, {
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: item.spaceId,
      });
    }

    const now = new Date().toISOString();
    const updatedAsk: NeedsYouAsk = {
      ...ask,
      approvals: [
        ...ask.approvals,
        {
          memberId: ctx.member.id,
          optionId,
          approvedAt: now,
          verifiedWithPin,
        },
      ],
    };

    const parentCount = this.listMembers().filter((m) => m.role === 'parent').length;
    const isResolved = isNeedsYouAskResolved(updatedAsk, parentCount);
    let nextStatus: ItemStatus = 'needs_you';

    if (isResolved) {
      updatedAsk.resolvedAt = now;
      updatedAsk.selectedOptionId = optionId;
      const selected = ask.options.find((o) => o.id === optionId);
      nextStatus = selected?.style === 'danger' ? 'canceled' : 'done';
    }

    const { placeholders, params } = this.buildInClause(effective);
    this.db.run(
      `UPDATE items SET status = ?, needs_you_json = ?, updated_at = ?
       WHERE id = ? AND space_id IN (${placeholders})`,
      [nextStatus, JSON.stringify(updatedAsk), now, itemId, ...params]
    );

    this.recordAudit({
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      spaceId: item.spaceId,
      action: 'items:resolve_needs_you',
      outcome: isResolved ? 'allowed' : 'pending_approval',
      riskTier: ask.riskTier,
      reason: isResolved
        ? `Resolved Needs You ask "${ask.id}" with option "${optionId}".`
        : `Recorded partial approval from "${ctx.member.id}" for "${ask.target}".`,
      metadata: { itemId, optionId, verifiedWithPin, isResolved },
    });

    return this.getItem(ctx, itemId)!;
  }

  addItemComment(
    ctx: AccessContext,
    itemId: string,
    body: string,
    authorType: ItemComment['authorType'] = 'member'
  ): ItemComment {
    const effective = this.requireEffectiveSpaces(ctx, 'items:add_comment');
    const item = this.getItem(ctx, itemId);
    if (!item) {
      throw new AccessDeniedError(
        `Cannot comment on item "${itemId}" outside EffectiveSpaces [${effective.join(', ')}].`,
        { actorMemberId: ctx.member.id, botId: ctx.bot.id, spaceId: ctx.activeSpace }
      );
    }

    const id = `cmt_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const authorId = authorType === 'bot' ? ctx.bot.id : ctx.member.id;

    this.db.run(
      `INSERT INTO item_comments (id, item_id, space_id, author_type, author_id, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, itemId, item.spaceId, authorType, authorId, body, now]
    );

    return {
      id,
      itemId,
      spaceId: item.spaceId,
      authorType,
      authorId,
      body,
      createdAt: now,
    };
  }

  listItemComments(ctx: AccessContext, itemId: string): ItemComment[] {
    const effective = this.requireEffectiveSpaces(ctx, 'items:list_comments');
    const { placeholders, params } = this.buildInClause(effective);

    const rows = this.db.all<CommentRow>(
      `SELECT * FROM item_comments WHERE item_id = ? AND space_id IN (${placeholders}) ORDER BY created_at ASC`,
      [itemId, ...params]
    );
    return rows.map((row) => ({
      id: row.id,
      itemId: row.item_id,
      spaceId: row.space_id,
      authorType: row.author_type,
      authorId: row.author_id,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Space-Scoped Chat Messages
  // ---------------------------------------------------------------------------

  listMessages(ctx: AccessContext, limit = 100): ChatMessage[] {
    const effective = this.requireEffectiveSpaces(ctx, 'messages:list');
    const { placeholders, params } = this.buildInClause(effective);

    const rows = this.db.all<MessageRow>(
      `SELECT * FROM messages WHERE bot_id = ? AND space_id IN (${placeholders}) ORDER BY created_at ASC LIMIT ?`,
      [ctx.bot.id, ...params, limit]
    );
    return rows.map((row) => ({
      id: row.id,
      spaceId: row.space_id,
      botId: row.bot_id,
      senderType: row.sender_type,
      senderId: row.sender_id,
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  addMessage(ctx: AccessContext, input: CreateMessageInput): ChatMessage {
    const effective = this.requireEffectiveSpaces(ctx, 'messages:create');
    const targetSpace = effective[0]!;
    const id = `msg_${crypto.randomUUID().slice(0, 8)}`;
    const now = input.createdAt ?? new Date().toISOString();

    this.db.run(
      `INSERT INTO messages (id, space_id, bot_id, sender_type, sender_id, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, targetSpace, ctx.bot.id, input.senderType, input.senderId, input.content, now]
    );

    return {
      id,
      spaceId: targetSpace,
      botId: ctx.bot.id,
      senderType: input.senderType,
      senderId: input.senderId,
      content: input.content,
      createdAt: now,
    };
  }

  // ---------------------------------------------------------------------------
  // Space-Scoped Memory Entries (Pre-LLM Context Store)
  // ---------------------------------------------------------------------------

  listMemoryEntries(ctx: AccessContext, botOnly = false): MemoryEntry[] {
    const effective = this.requireEffectiveSpaces(ctx, 'memory:list');
    const { placeholders, params } = this.buildInClause(effective);

    let sql = `SELECT * FROM memory_entries WHERE space_id IN (${placeholders})`;
    const queryParams: SQLInputValue[] = [...params];

    if (botOnly) {
      sql += ' AND bot_id = ?';
      queryParams.push(ctx.bot.id);
    }
    sql += ' ORDER BY updated_at DESC';

    return this.db.all<MemoryRow>(sql, queryParams).map(this.mapMemoryRow);
  }

  searchMemoryEntries(ctx: AccessContext, query: string): MemoryEntry[] {
    const effective = this.requireEffectiveSpaces(ctx, 'memory:search');
    const { placeholders, params } = this.buildInClause(effective);
    const pattern = `%${query.trim()}%`;

    const rows = this.db.all<MemoryRow>(
      `SELECT * FROM memory_entries
       WHERE space_id IN (${placeholders})
         AND (title LIKE ? OR content LIKE ? OR tags_json LIKE ?)
       ORDER BY updated_at DESC`,
      [...params, pattern, pattern, pattern]
    );
    return rows.map(this.mapMemoryRow);
  }

  addMemoryEntry(ctx: AccessContext, input: CreateMemoryInput): MemoryEntry {
    return this.addMemoryEntryWithAudit(ctx, input).entry;
  }

  addMemoryEntryWithAudit(
    ctx: AccessContext,
    input: CreateMemoryInput
  ): { entry: MemoryEntry; auditEntry: AuditLogEntry } {
    const effective = this.requireEffectiveSpaces(ctx, 'memory:create');
    const targetSpace = effective[0]!;
    const id = `mem_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    this.db.run(
      `INSERT INTO memory_entries (id, space_id, bot_id, created_by_member_id, title, content, tags_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        targetSpace,
        ctx.bot.id,
        ctx.member.id,
        input.title,
        input.content,
        JSON.stringify(input.tags ?? []),
        now,
        now,
      ]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      spaceId: targetSpace,
      action: 'memory:create',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Stored memory "${input.title}" in "${targetSpace}".`,
      metadata: {
        memoryId: id,
        undo: {
          kind: 'delete_memory',
          memoryId: id,
          spaceId: targetSpace,
        },
      },
    });

    const row = this.db.get<MemoryRow>('SELECT * FROM memory_entries WHERE id = ?', [id])!;
    return { entry: this.mapMemoryRow(row), auditEntry };
  }

  deleteMemoryEntry(ctx: AccessContext, memoryId: string): boolean {
    const effective = this.requireEffectiveSpaces(ctx, 'memory:delete');
    const { placeholders, params } = this.buildInClause(effective);
    const result = this.db.run(
      `DELETE FROM memory_entries WHERE id = ? AND space_id IN (${placeholders})`,
      [memoryId, ...params]
    );
    return Number(result.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // Space-Scoped Household Artifacts (Grocery List, Meal Plan, Checklists, Notes)
  // ---------------------------------------------------------------------------

  listArtifacts(ctx: AccessContext, filter?: { kind?: ArtifactKind }): Artifact[] {
    const effective = this.requireEffectiveSpaces(ctx, 'artifacts:list');
    const { placeholders, params } = this.buildInClause(effective);

    let sql = `SELECT * FROM artifacts WHERE space_id IN (${placeholders})`;
    const queryParams: SQLInputValue[] = [...params];

    if (filter?.kind) {
      sql += ' AND kind = ?';
      queryParams.push(filter.kind);
    }
    sql += ' ORDER BY updated_at DESC';

    return this.db.all<ArtifactRow>(sql, queryParams).map((r) => this.mapArtifactRow(r));
  }

  getArtifact(ctx: AccessContext, artifactId: string): Artifact | null {
    const effective = this.requireEffectiveSpaces(ctx, 'artifacts:get');
    const { placeholders, params } = this.buildInClause(effective);

    const row = this.db.get<ArtifactRow>(
      `SELECT * FROM artifacts WHERE id = ? AND space_id IN (${placeholders})`,
      [artifactId, ...params]
    );
    return row ? this.mapArtifactRow(row) : null;
  }

  findArtifactByKind(ctx: AccessContext, kind: ArtifactKind): Artifact | null {
    const effective = this.requireEffectiveSpaces(ctx, 'artifacts:find');
    const { placeholders, params } = this.buildInClause(effective);

    const row = this.db.get<ArtifactRow>(
      `SELECT * FROM artifacts WHERE kind = ? AND space_id IN (${placeholders}) ORDER BY updated_at DESC LIMIT 1`,
      [kind, ...params]
    );
    return row ? this.mapArtifactRow(row) : null;
  }

  createArtifact(ctx: AccessContext, input: CreateArtifactInput): Artifact {
    return this.createArtifactWithAudit(ctx, input).artifact;
  }

  createArtifactWithAudit(
    ctx: AccessContext,
    input: CreateArtifactInput
  ): { artifact: Artifact; auditEntry: AuditLogEntry } {
    const effective = this.requireEffectiveSpaces(ctx, 'artifacts:create');
    const targetSpace = effective[0]!;
    return this.createArtifactInternal({
      spaceId: targetSpace,
      kind: input.kind,
      title: input.title,
      ownerBotId: input.ownerBotId ?? ctx.bot.id,
      content: input.content,
      markdown: input.markdown,
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      updatedByBotId: input.updatedByBotId === undefined ? ctx.bot.id : input.updatedByBotId,
    });
  }

  addArtifactItemsWithAudit(
    ctx: AccessContext,
    artifactId: string,
    rawItems: ArtifactItemInput[],
    options?: { addedBy?: string; updatedByBotId?: string | null }
  ): {
    artifact: Artifact;
    addedItems: ChecklistItem[];
    dedupedItems: string[];
    auditEntry: AuditLogEntry | null;
  } {
    this.requireEffectiveSpaces(ctx, 'artifacts:add_items');
    const artifact = this.getArtifact(ctx, artifactId);
    if (!artifact) {
      throw new NotFoundError(`Artifact "${artifactId}" not found in active space "${ctx.activeSpace}".`);
    }

    return this.addArtifactItemsInternal(artifact, rawItems, {
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      addedBy: options?.addedBy ?? `${ctx.bot.name} · ${ctx.member.displayName}`,
      updatedByBotId: options?.updatedByBotId === undefined ? ctx.bot.id : options.updatedByBotId,
    });
  }

  toggleArtifactItemWithAudit(
    ctx: AccessContext,
    artifactId: string,
    itemIdOrText: string,
    patch?: ArtifactItemPatch,
    options?: { updatedByBotId?: string | null }
  ): { artifact: Artifact; item: ChecklistItem; auditEntry: AuditLogEntry } {
    this.requireEffectiveSpaces(ctx, 'artifacts:toggle_item');
    const artifact = this.getArtifact(ctx, artifactId);
    if (!artifact) {
      throw new NotFoundError(`Artifact "${artifactId}" not found in active space "${ctx.activeSpace}".`);
    }

    return this.updateOrToggleArtifactItemInternal(artifact, itemIdOrText, patch, {
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      updatedByBotId: options?.updatedByBotId === undefined ? ctx.bot.id : options.updatedByBotId,
      allowTextMatch: true,
    });
  }

  // ---------------------------------------------------------------------------
  // Member-Scoped Artifacts REST Helpers (Enforces resolveMemberPermittedSpaces)
  // ---------------------------------------------------------------------------

  private requireMemberSpaceAccess(
    member: FamilyMember,
    spaceId: SpaceId,
    action: string,
    write = false
  ): void {
    const permitted = resolveMemberPermittedSpaces(member);
    if (!permitted.includes(spaceId)) {
      const reason = `Zero-leakage ACL blocked "${action}" for member="${member.id}" (${member.role}) in space="${spaceId}".`;
      this.recordAudit({
        actorMemberId: member.id,
        spaceId,
        action,
        outcome: 'denied',
        riskTier: write ? 1 : 0,
        reason,
      });
      throw new AccessDeniedError(reason, { actorMemberId: member.id, spaceId });
    }
    if (write) {
      if (member.role === 'kiosk') {
        const reason = `Un-elevated kiosk profile cannot perform write "${action}".`;
        this.recordAudit({
          actorMemberId: member.id,
          spaceId,
          action,
          outcome: 'denied',
          riskTier: 1,
          reason,
        });
        throw new AccessDeniedError(reason, { actorMemberId: member.id, spaceId });
      }
      if (spaceId === 'family:parents' && member.role !== 'parent') {
        const reason = `Only parents may modify family:parents artifacts ("${action}").`;
        this.recordAudit({
          actorMemberId: member.id,
          spaceId,
          action,
          outcome: 'denied',
          riskTier: 2,
          reason,
        });
        throw new AccessDeniedError(reason, { actorMemberId: member.id, spaceId });
      }
    }
  }

  private requireArtifactForMember(
    member: FamilyMember,
    artifactId: string,
    action: string,
    write = false
  ): Artifact {
    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [artifactId]);
    if (!row) {
      throw new NotFoundError(`Artifact "${artifactId}" not found.`);
    }
    this.requireMemberSpaceAccess(member, row.space_id, action, write);
    return this.mapArtifactRow(row);
  }

  listArtifactsForMember(
    member: FamilyMember,
    filter?: { spaceId?: SpaceId; kind?: ArtifactKind }
  ): Artifact[] {
    const permitted = resolveMemberPermittedSpaces(member);
    if (filter?.spaceId) {
      this.requireMemberSpaceAccess(member, filter.spaceId, 'artifacts:list', false);
    }
    const targetSpaces = filter?.spaceId ? [filter.spaceId] : permitted;
    if (targetSpaces.length === 0) {
      return [];
    }

    const { placeholders, params } = this.buildInClause(targetSpaces);
    let sql = `SELECT * FROM artifacts WHERE space_id IN (${placeholders})`;
    const queryParams: SQLInputValue[] = [...params];

    if (filter?.kind) {
      sql += ' AND kind = ?';
      queryParams.push(filter.kind);
    }
    sql += ' ORDER BY updated_at DESC';

    return this.db.all<ArtifactRow>(sql, queryParams).map((r) => this.mapArtifactRow(r));
  }

  getArtifactForMember(member: FamilyMember, artifactId: string): Artifact {
    return this.requireArtifactForMember(member, artifactId, 'artifacts:get', false);
  }

  createArtifactForMember(
    member: FamilyMember,
    input: {
      spaceId: SpaceId;
      kind: ArtifactKind;
      title: string;
      ownerBotId?: string;
      content?: ArtifactContent;
      markdown?: string;
    }
  ): { artifact: Artifact; auditEntry: AuditLogEntry } {
    this.requireMemberSpaceAccess(member, input.spaceId, 'artifacts:create', true);
    const defaultOwner =
      input.kind === 'grocery_list' || input.kind === 'meal_plan'
        ? 'home-chef'
        : input.spaceId === 'family:parents'
          ? 'household-cfo'
          : 'scheduler';
    return this.createArtifactInternal({
      spaceId: input.spaceId,
      kind: input.kind,
      title: input.title,
      ownerBotId: input.ownerBotId ?? defaultOwner,
      content: input.content,
      markdown: input.markdown,
      actorMemberId: member.id,
      botId: null,
      updatedByBotId: null,
    });
  }

  updateArtifactForMember(
    member: FamilyMember,
    artifactId: string,
    patch: { title?: string; content?: ArtifactContent; markdown?: string }
  ): { artifact: Artifact; auditEntry: AuditLogEntry } {
    const current = this.requireArtifactForMember(member, artifactId, 'artifacts:update', true);
    const nextTitle = patch.title !== undefined ? patch.title.trim() || current.title : current.title;
    const nextContent: ArtifactContent = {
      ...(current.content ?? {}),
      ...(patch.content ?? {}),
      ...(patch.markdown !== undefined ? { markdown: patch.markdown } : {}),
    };
    const nextVersion = current.version + 1;
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE artifacts
       SET title = ?, content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = NULL, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [nextTitle, JSON.stringify(nextContent), nextVersion, member.id, now, current.id, current.spaceId]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: member.id,
      spaceId: current.spaceId,
      action: 'artifacts:update',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Updated artifact "${nextTitle}" (v${nextVersion}).`,
      metadata: { artifactId: current.id, version: nextVersion },
    });

    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [current.id])!;
    return { artifact: this.mapArtifactRow(row), auditEntry };
  }

  addArtifactItemsForMember(
    member: FamilyMember,
    artifactId: string,
    rawItems: ArtifactItemInput[],
    options?: { addedBy?: string; updatedByBotId?: string | null }
  ): {
    artifact: Artifact;
    addedItems: ChecklistItem[];
    dedupedItems: string[];
    auditEntry: AuditLogEntry | null;
  } {
    const current = this.requireArtifactForMember(member, artifactId, 'artifacts:add_items', true);
    return this.addArtifactItemsInternal(current, rawItems, {
      actorMemberId: member.id,
      botId: options?.updatedByBotId ?? null,
      addedBy: options?.addedBy ?? member.displayName,
      updatedByBotId: options?.updatedByBotId ?? null,
    });
  }

  updateArtifactItemForMember(
    member: FamilyMember,
    artifactId: string,
    itemId: string,
    patch: ArtifactItemPatch
  ): { artifact: Artifact; item: ChecklistItem; auditEntry: AuditLogEntry } {
    const current = this.requireArtifactForMember(member, artifactId, 'artifacts:update_item', true);
    return this.updateOrToggleArtifactItemInternal(current, itemId, patch, {
      actorMemberId: member.id,
      botId: null,
      updatedByBotId: null,
      allowTextMatch: false,
    });
  }

  deleteArtifactItemForMember(
    member: FamilyMember,
    artifactId: string,
    itemId: string
  ): { artifact: Artifact; deletedItemId: string; auditEntry: AuditLogEntry } {
    const current = this.requireArtifactForMember(member, artifactId, 'artifacts:delete_item', true);
    const items = [...(current.content.items ?? [])];
    const target = items.find((i) => i.id === itemId);
    if (!target) {
      throw new NotFoundError(`Item "${itemId}" not found in artifact "${artifactId}".`);
    }

    const nextItems = items.filter((i) => i.id !== itemId);
    const nextContent: ArtifactContent = { ...current.content, items: nextItems };
    const nextVersion = current.version + 1;
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE artifacts
       SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = NULL, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [JSON.stringify(nextContent), nextVersion, member.id, now, current.id, current.spaceId]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: member.id,
      spaceId: current.spaceId,
      action: 'artifacts:delete_item',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Removed "${target.text}" from "${current.title}".`,
      metadata: {
        artifactId: current.id,
        itemId: target.id,
        undo: {
          kind: 'restore_artifact_item',
          artifactId: current.id,
          itemId: target.id,
          previousItem: target,
          spaceId: current.spaceId,
        },
      },
    });

    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [current.id])!;
    return { artifact: this.mapArtifactRow(row), deletedItemId: itemId, auditEntry };
  }

  clearCheckedArtifactItemsForMember(
    member: FamilyMember,
    artifactId: string
  ): { artifact: Artifact; removedCount: number; auditEntry: AuditLogEntry | null } {
    const current = this.requireArtifactForMember(member, artifactId, 'artifacts:clear_checked', true);
    const items = [...(current.content.items ?? [])];
    const removedItems = items.filter((i) => i.checked);
    if (removedItems.length === 0) {
      return { artifact: current, removedCount: 0, auditEntry: null };
    }

    const nextItems = items.filter((i) => !i.checked);
    const nextContent: ArtifactContent = { ...current.content, items: nextItems };
    const nextVersion = current.version + 1;
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE artifacts
       SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = NULL, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [JSON.stringify(nextContent), nextVersion, member.id, now, current.id, current.spaceId]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: member.id,
      spaceId: current.spaceId,
      action: 'artifacts:clear_checked',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Cleared ${removedItems.length} checked item(s) from "${current.title}".`,
      metadata: {
        artifactId: current.id,
        removedCount: removedItems.length,
        undo: {
          kind: 'restore_artifact_items',
          artifactId: current.id,
          previousItems: removedItems,
          spaceId: current.spaceId,
        },
      },
    });

    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [current.id])!;
    return { artifact: this.mapArtifactRow(row), removedCount: removedItems.length, auditEntry };
  }

  deleteArtifactForMember(
    member: FamilyMember,
    artifactId: string
  ): { deleted: true; artifact: Artifact } {
    const current = this.requireArtifactForMember(member, artifactId, 'artifacts:delete', true);
    if (current.spaceId === 'family:parents' && member.role !== 'parent') {
      throw new AccessDeniedError('Only parents may delete family:parents artifacts.', {
        actorMemberId: member.id,
        spaceId: current.spaceId,
      });
    }

    this.db.run('DELETE FROM artifacts WHERE id = ? AND space_id = ?', [
      current.id,
      current.spaceId,
    ]);

    this.recordAudit({
      actorMemberId: member.id,
      spaceId: current.spaceId,
      action: 'artifacts:delete',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Deleted artifact "${current.title}" (${current.id}) in "${current.spaceId}".`,
      metadata: { artifactId: current.id, title: current.title, kind: current.kind },
    });

    return { deleted: true, artifact: current };
  }

  private createArtifactInternal(params: {
    spaceId: SpaceId;
    kind: ArtifactKind;
    title: string;
    ownerBotId: string;
    content?: ArtifactContent;
    markdown?: string;
    actorMemberId: string;
    botId: string | null;
    updatedByBotId: string | null;
  }): { artifact: Artifact; auditEntry: AuditLogEntry } {
    const id = `art_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const title = params.title.trim() || 'Untitled Artifact';
    const content: ArtifactContent = {
      ...(params.content ?? {}),
    };
    if (params.markdown !== undefined && content.markdown === undefined) {
      content.markdown = params.markdown;
    }
    if ((params.kind === 'grocery_list' || params.kind === 'checklist') && !content.items) {
      content.items = [];
    }
    if (params.kind === 'meal_plan' && !content.days) {
      content.days = [];
    }
    if (params.kind === 'note' && content.markdown === undefined) {
      content.markdown = '';
    }

    this.db.run(
      `INSERT INTO artifacts (
        id, space_id, kind, title, owner_bot_id, content_json, version,
        updated_by_member_id, updated_by_bot_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [
        id,
        params.spaceId,
        params.kind,
        title,
        params.ownerBotId,
        JSON.stringify(content),
        params.actorMemberId,
        params.updatedByBotId,
        now,
        now,
      ]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: params.actorMemberId,
      botId: params.botId,
      spaceId: params.spaceId,
      action: 'artifacts:create',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Created ${params.kind} artifact "${title}" in "${params.spaceId}".`,
      metadata: {
        artifactId: id,
        kind: params.kind,
        undo: {
          kind: 'delete_artifact',
          artifactId: id,
          spaceId: params.spaceId,
        },
      },
    });

    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [id])!;
    return { artifact: this.mapArtifactRow(row), auditEntry };
  }

  private addArtifactItemsInternal(
    artifact: Artifact,
    rawItems: ArtifactItemInput[],
    meta: {
      actorMemberId: string;
      botId: string | null;
      addedBy: string;
      updatedByBotId: string | null;
    }
  ): {
    artifact: Artifact;
    addedItems: ChecklistItem[];
    dedupedItems: string[];
    auditEntry: AuditLogEntry | null;
  } {
    const existingItems = [...(artifact.content.items ?? [])];
    const uncheckedKeys = new Set(
      existingItems
        .filter((i) => !i.checked)
        .map((i) => i.text.trim().toLowerCase())
    );

    const now = new Date().toISOString();
    const addedItems: ChecklistItem[] = [];
    const dedupedItems: string[] = [];

    for (const raw of rawItems) {
      const text = (typeof raw === 'string' ? raw : raw.text).trim();
      if (!text) continue;
      const key = text.toLowerCase();
      if (uncheckedKeys.has(key)) {
        dedupedItems.push(text);
        continue;
      }
      uncheckedKeys.add(key);
      const item: ChecklistItem = {
        id: `itm_${crypto.randomUUID().slice(0, 8)}`,
        text,
        ...(typeof raw !== 'string' && raw.category?.trim()
          ? { category: raw.category.trim() }
          : {}),
        ...(typeof raw !== 'string' && raw.quantity?.trim()
          ? { quantity: raw.quantity.trim() }
          : {}),
        checked: false,
        addedBy: meta.addedBy,
        addedAt: now,
      };
      addedItems.push(item);
      existingItems.push(item);
    }

    if (addedItems.length === 0) {
      return { artifact, addedItems: [], dedupedItems, auditEntry: null };
    }

    const nextContent: ArtifactContent = {
      ...artifact.content,
      items: existingItems,
    };
    const nextVersion = artifact.version + 1;

    this.db.run(
      `UPDATE artifacts
       SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = ?, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [
        JSON.stringify(nextContent),
        nextVersion,
        meta.actorMemberId,
        meta.updatedByBotId,
        now,
        artifact.id,
        artifact.spaceId,
      ]
    );

    const addedNames = addedItems.map((i) => i.text);
    const auditEntry = this.recordAudit({
      actorMemberId: meta.actorMemberId,
      botId: meta.botId,
      spaceId: artifact.spaceId,
      action: 'artifacts:add_items',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Added [${addedNames.join(', ')}] to "${artifact.title}" in "${artifact.spaceId}".`,
      metadata: {
        artifactId: artifact.id,
        addedItems: addedNames,
        dedupedItems,
        undo: {
          kind: 'remove_artifact_items',
          artifactId: artifact.id,
          itemIds: addedItems.map((i) => i.id),
          spaceId: artifact.spaceId,
        },
      },
    });

    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [artifact.id])!;
    return {
      artifact: this.mapArtifactRow(row),
      addedItems,
      dedupedItems,
      auditEntry,
    };
  }

  private updateOrToggleArtifactItemInternal(
    artifact: Artifact,
    itemIdOrText: string,
    patch: ArtifactItemPatch | undefined,
    meta: {
      actorMemberId: string;
      botId: string | null;
      updatedByBotId: string | null;
      allowTextMatch: boolean;
    }
  ): { artifact: Artifact; item: ChecklistItem; auditEntry: AuditLogEntry } {
    const items = [...(artifact.content.items ?? [])];
    const lookup = itemIdOrText.trim().toLowerCase();
    const index = items.findIndex(
      (i) =>
        i.id === itemIdOrText ||
        (meta.allowTextMatch && i.text.trim().toLowerCase() === lookup)
    );
    if (index < 0) {
      throw new NotFoundError(`Item "${itemIdOrText}" not found in artifact "${artifact.title}".`);
    }

    const previousItem = { ...items[index]! };
    const nextChecked =
      patch?.checked !== undefined
        ? patch.checked
        : patch?.text === undefined && patch?.quantity === undefined && patch?.category === undefined
          ? !previousItem.checked
          : previousItem.checked;

    const updatedItem: ChecklistItem = {
      ...previousItem,
      checked: nextChecked,
      text: patch?.text !== undefined ? patch.text.trim() || previousItem.text : previousItem.text,
    };
    if (patch?.quantity === null) {
      delete updatedItem.quantity;
    } else if (patch?.quantity !== undefined) {
      const q = patch.quantity.trim();
      if (q) updatedItem.quantity = q;
      else delete updatedItem.quantity;
    }
    if (patch?.category === null) {
      delete updatedItem.category;
    } else if (patch?.category !== undefined) {
      const c = patch.category.trim();
      if (c) updatedItem.category = c;
      else delete updatedItem.category;
    }

    items[index] = updatedItem;
    const nextContent: ArtifactContent = { ...artifact.content, items };
    const nextVersion = artifact.version + 1;
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE artifacts
       SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = ?, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [
        JSON.stringify(nextContent),
        nextVersion,
        meta.actorMemberId,
        meta.updatedByBotId,
        now,
        artifact.id,
        artifact.spaceId,
      ]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: meta.actorMemberId,
      botId: meta.botId,
      spaceId: artifact.spaceId,
      action: 'artifacts:update_item',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Updated item "${updatedItem.text}" (${updatedItem.checked ? 'checked' : 'unchecked'}) in "${artifact.title}".`,
      metadata: {
        artifactId: artifact.id,
        itemId: updatedItem.id,
        checked: updatedItem.checked,
        undo: {
          kind: 'restore_artifact_item',
          artifactId: artifact.id,
          itemId: updatedItem.id,
          previousItem,
          spaceId: artifact.spaceId,
        },
      },
    });

    const row = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [artifact.id])!;
    return {
      artifact: this.mapArtifactRow(row),
      item: updatedItem,
      auditEntry,
    };
  }

  // ---------------------------------------------------------------------------
  // Space-Scoped Shared Family Calendar (Bot/AccessContext + Member REST CRUD)
  // ---------------------------------------------------------------------------

  listCalendarEvents(ctx: AccessContext, filter?: CalendarEventFilter): CalendarEvent[] {
    const effective = this.requireEffectiveSpaces(ctx, 'calendar:list');
    return this.queryCalendarEvents(effective, filter);
  }

  getCalendarEvent(ctx: AccessContext, eventId: string): CalendarEvent | null {
    const effective = this.requireEffectiveSpaces(ctx, 'calendar:get');
    const { placeholders, params } = this.buildInClause(effective);
    const row = this.db.get<CalendarEventRow>(
      `SELECT * FROM calendar_events WHERE id = ? AND space_id IN (${placeholders})`,
      [eventId, ...params]
    );
    return row ? this.mapCalendarEventRow(row) : null;
  }

  createCalendarEvent(ctx: AccessContext, input: CreateCalendarEventInput): CalendarEvent {
    return this.createCalendarEventWithAudit(ctx, input).event;
  }

  createCalendarEventWithAudit(
    ctx: AccessContext,
    input: CreateCalendarEventInput
  ): { event: CalendarEvent; auditEntry: AuditLogEntry } {
    const effective = this.requireEffectiveSpaces(ctx, 'calendar:create');
    const targetSpace = effective[0]!;
    return this.createCalendarEventInternal({
      spaceId: targetSpace,
      input,
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      defaultSource: input.source ?? 'scheduler_bot',
    });
  }

  updateCalendarEventWithAudit(
    ctx: AccessContext,
    eventId: string,
    patch: UpdateCalendarEventPatch
  ): { event: CalendarEvent; auditEntry: AuditLogEntry } {
    this.requireEffectiveSpaces(ctx, 'calendar:update');
    const current = this.getCalendarEvent(ctx, eventId);
    if (!current) {
      throw new NotFoundError(
        `Calendar event "${eventId}" not found in active space "${ctx.activeSpace}".`
      );
    }
    if (patch.spaceId && patch.spaceId !== current.spaceId) {
      this.requireEffectiveSpaces(
        { member: ctx.member, bot: ctx.bot, activeSpace: patch.spaceId },
        'calendar:update'
      );
    }
    return this.updateCalendarEventInternal(current, patch, {
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
    });
  }

  deleteCalendarEventWithAudit(
    ctx: AccessContext,
    eventId: string
  ): { deleted: true; event: CalendarEvent; auditEntry: AuditLogEntry } {
    this.requireEffectiveSpaces(ctx, 'calendar:delete');
    const current = this.getCalendarEvent(ctx, eventId);
    if (!current) {
      throw new NotFoundError(
        `Calendar event "${eventId}" not found in active space "${ctx.activeSpace}".`
      );
    }
    return this.deleteCalendarEventInternal(current, {
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
    });
  }

  listCalendarEventsForMember(
    member: FamilyMember,
    filter?: CalendarEventFilter & { spaceId?: SpaceId }
  ): CalendarEvent[] {
    const permitted = resolveMemberPermittedSpaces(member);
    if (filter?.spaceId) {
      this.requireMemberSpaceAccess(member, filter.spaceId, 'calendar:list', false);
    }
    const targetSpaces = filter?.spaceId ? [filter.spaceId] : permitted;
    return this.queryCalendarEvents(targetSpaces, filter);
  }

  getCalendarEventForMember(member: FamilyMember, eventId: string): CalendarEvent {
    return this.requireCalendarEventForMember(member, eventId, 'calendar:get', false);
  }

  createCalendarEventForMember(
    member: FamilyMember,
    input: CreateCalendarEventInput & { spaceId: SpaceId }
  ): { event: CalendarEvent; auditEntry: AuditLogEntry } {
    this.requireMemberSpaceAccess(member, input.spaceId, 'calendar:create', true);
    return this.createCalendarEventInternal({
      spaceId: input.spaceId,
      input,
      actorMemberId: member.id,
      botId: null,
      defaultSource: input.source ?? 'local',
    });
  }

  updateCalendarEventForMember(
    member: FamilyMember,
    eventId: string,
    patch: UpdateCalendarEventPatch
  ): { event: CalendarEvent; auditEntry: AuditLogEntry } {
    const current = this.requireCalendarEventForMember(member, eventId, 'calendar:update', true);
    if (patch.spaceId && patch.spaceId !== current.spaceId) {
      this.requireMemberSpaceAccess(member, patch.spaceId, 'calendar:update', true);
    }
    return this.updateCalendarEventInternal(current, patch, {
      actorMemberId: member.id,
      botId: null,
    });
  }

  deleteCalendarEventForMember(
    member: FamilyMember,
    eventId: string
  ): { deleted: true; event: CalendarEvent; auditEntry: AuditLogEntry } {
    const current = this.requireCalendarEventForMember(member, eventId, 'calendar:delete', true);
    if (current.spaceId === 'family:parents' && member.role !== 'parent') {
      throw new AccessDeniedError('Only parents may delete family:parents calendar events.', {
        actorMemberId: member.id,
        spaceId: current.spaceId,
      });
    }
    return this.deleteCalendarEventInternal(current, {
      actorMemberId: member.id,
      botId: null,
    });
  }

  private requireCalendarEventForMember(
    member: FamilyMember,
    eventId: string,
    action: string,
    write = false
  ): CalendarEvent {
    const row = this.db.get<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = ?', [
      eventId,
    ]);
    if (!row) {
      throw new NotFoundError(`Calendar event "${eventId}" not found.`);
    }
    this.requireMemberSpaceAccess(member, row.space_id, action, write);
    return this.mapCalendarEventRow(row);
  }

  private normalizeCalendarWindow(startAt: string, endAt: string): {
    startIso: string;
    endIso: string;
  } {
    const startMs = Date.parse(startAt);
    const endMs = Date.parse(endAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      throw new Error('Calendar event startAt and endAt must be valid ISO timestamps.');
    }
    if (endMs <= startMs) {
      throw new Error('Calendar event endAt must be after startAt.');
    }
    return {
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
    };
  }

  private queryCalendarEvents(
    targetSpaces: SpaceId[],
    filter?: CalendarEventFilter
  ): CalendarEvent[] {
    if (targetSpaces.length === 0) return [];
    const { placeholders, params } = this.buildInClause(targetSpaces);
    let sql = `SELECT * FROM calendar_events WHERE space_id IN (${placeholders})`;
    const queryParams: SQLInputValue[] = [...params];

    if (filter?.from) {
      const fromMs = Date.parse(filter.from);
      if (Number.isFinite(fromMs)) {
        sql += ' AND end_at > ?';
        queryParams.push(new Date(fromMs).toISOString());
      }
    }
    if (filter?.to) {
      const toMs = Date.parse(filter.to);
      if (Number.isFinite(toMs)) {
        sql += ' AND start_at < ?';
        queryParams.push(new Date(toMs).toISOString());
      }
    }
    if (filter?.category) {
      sql += ' AND category = ?';
      queryParams.push(filter.category);
    }

    sql += ' ORDER BY start_at ASC, created_at ASC';

    const events = this.db
      .all<CalendarEventRow>(sql, queryParams)
      .map((r) => this.mapCalendarEventRow(r));

    if (filter?.memberId) {
      const targetMemberId = filter.memberId;
      return events.filter((evt) => evt.memberIds.includes(targetMemberId));
    }
    return events;
  }

  private createCalendarEventInternal(params: {
    spaceId: SpaceId;
    input: CreateCalendarEventInput;
    actorMemberId: string;
    botId: string | null;
    defaultSource: CalendarEventSource;
  }): { event: CalendarEvent; auditEntry: AuditLogEntry } {
    const title = params.input.title.trim();
    if (!title) {
      throw new Error('Calendar event title is required.');
    }

    const { startIso, endIso } = this.normalizeCalendarWindow(
      params.input.startAt,
      params.input.endAt
    );
    const id = `cal_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const memberIds = Array.from(
      new Set((params.input.memberIds ?? []).map((m) => m.trim()).filter(Boolean))
    );
    const description = params.input.description?.trim() || null;
    const location = params.input.location?.trim() || null;
    const category: CalendarEventCategory = params.input.category ?? 'family';
    const source: CalendarEventSource = params.input.source ?? params.defaultSource;
    const attenuated = Boolean(params.input.attenuated);

    this.db.run(
      `INSERT INTO calendar_events (
        id, space_id, title, description, location, start_at, end_at,
        all_day, member_ids_json, category, source, attenuated,
        created_by_member_id, created_by_bot_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.spaceId,
        title,
        description,
        location,
        startIso,
        endIso,
        params.input.allDay ? 1 : 0,
        JSON.stringify(memberIds),
        category,
        source,
        attenuated ? 1 : 0,
        params.actorMemberId,
        params.botId,
        now,
        now,
      ]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: params.actorMemberId,
      botId: params.botId,
      spaceId: params.spaceId,
      action: 'calendar:create',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Scheduled "${title}" in "${params.spaceId}".`,
      metadata: {
        eventId: id,
        spaceId: params.spaceId,
        startAt: startIso,
        endAt: endIso,
        undo: {
          kind: 'delete_calendar_event',
          eventId: id,
          spaceId: params.spaceId,
        },
      },
    });

    const row = this.db.get<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = ?', [id])!;
    return { event: this.mapCalendarEventRow(row), auditEntry };
  }

  private updateCalendarEventInternal(
    current: CalendarEvent,
    patch: UpdateCalendarEventPatch,
    meta: { actorMemberId: string; botId: string | null }
  ): { event: CalendarEvent; auditEntry: AuditLogEntry } {
    const nextSpaceId = patch.spaceId ?? current.spaceId;
    const nextTitle =
      patch.title !== undefined ? patch.title.trim() || current.title : current.title;
    const nextDescription =
      patch.description === null
        ? null
        : patch.description !== undefined
          ? patch.description.trim() || null
          : (current.description ?? null);
    const nextLocation =
      patch.location === null
        ? null
        : patch.location !== undefined
          ? patch.location.trim() || null
          : (current.location ?? null);
    const { startIso, endIso } = this.normalizeCalendarWindow(
      patch.startAt ?? current.startAt,
      patch.endAt ?? current.endAt
    );
    const nextAllDay = patch.allDay !== undefined ? patch.allDay : current.allDay;
    const nextMemberIds =
      patch.memberIds !== undefined
        ? Array.from(new Set(patch.memberIds.map((m) => m.trim()).filter(Boolean)))
        : current.memberIds;
    const nextCategory = patch.category ?? current.category;
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE calendar_events
       SET space_id = ?, title = ?, description = ?, location = ?,
           start_at = ?, end_at = ?, all_day = ?, member_ids_json = ?,
           category = ?, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [
        nextSpaceId,
        nextTitle,
        nextDescription,
        nextLocation,
        startIso,
        endIso,
        nextAllDay ? 1 : 0,
        JSON.stringify(nextMemberIds),
        nextCategory,
        now,
        current.id,
        current.spaceId,
      ]
    );

    const auditEntry = this.recordAudit({
      actorMemberId: meta.actorMemberId,
      botId: meta.botId,
      spaceId: nextSpaceId,
      action: 'calendar:update',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Updated calendar event "${nextTitle}" in "${nextSpaceId}".`,
      metadata: {
        eventId: current.id,
        spaceId: nextSpaceId,
        undo: {
          kind: 'restore_calendar_event',
          eventId: current.id,
          previousEvent: current,
          spaceId: nextSpaceId,
        },
      },
    });

    const row = this.db.get<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = ?', [
      current.id,
    ])!;
    return { event: this.mapCalendarEventRow(row), auditEntry };
  }

  private deleteCalendarEventInternal(
    current: CalendarEvent,
    meta: { actorMemberId: string; botId: string | null }
  ): { deleted: true; event: CalendarEvent; auditEntry: AuditLogEntry } {
    this.db.run('DELETE FROM calendar_events WHERE id = ? AND space_id = ?', [
      current.id,
      current.spaceId,
    ]);

    const auditEntry = this.recordAudit({
      actorMemberId: meta.actorMemberId,
      botId: meta.botId,
      spaceId: current.spaceId,
      action: 'calendar:delete',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Deleted calendar event "${current.title}" (${current.id}) in "${current.spaceId}".`,
      metadata: {
        eventId: current.id,
        title: current.title,
        spaceId: current.spaceId,
        undo: {
          kind: 'restore_calendar_event',
          eventId: current.id,
          previousEvent: current,
          spaceId: current.spaceId,
        },
      },
    });

    return { deleted: true, event: current, auditEntry };
  }

  // ---------------------------------------------------------------------------
  // Inter-Bot Handoff Enforcement (`on_behalf_of`)
  // ---------------------------------------------------------------------------

  attemptInterBotHandoff(
    envelope: InterBotEnvelope,
    fromBot: BotManifest,
    toBot: BotManifest,
    onBehalfMember: FamilyMember
  ): PolicyDecision {
    const decision = canHandoffOnBehalfOf(envelope, fromBot, toBot, onBehalfMember);

    this.recordAudit({
      actorMemberId: onBehalfMember.id,
      botId: toBot.id,
      spaceId: envelope.activeSpace,
      action: `handoff:${fromBot.id}->${toBot.id}`,
      outcome: decision.allowed ? 'allowed' : 'denied',
      riskTier: decision.allowed ? 0 : 2,
      reason: decision.reason,
      metadata: {
        envelopeId: envelope.id,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        on_behalf_of: envelope.on_behalf_of,
        depth: envelope.depth,
      },
    });

    return decision;
  }

  // ---------------------------------------------------------------------------
  // Durable Jobs & Audit Log
  // ---------------------------------------------------------------------------

  enqueueJob(
    ctx: AccessContext,
    input: { jobType: string; runAt: string; payload?: Record<string, unknown> }
  ): JobRecord {
    const effective = this.requireEffectiveSpaces(ctx, 'jobs:enqueue');
    const targetSpace = effective[0]!;
    const id = `job_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    this.db.run(
      `INSERT INTO jobs (id, space_id, bot_id, job_type, status, run_at, payload_json, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?, NULL, ?, ?)`,
      [id, targetSpace, ctx.bot.id, input.jobType, input.runAt, JSON.stringify(input.payload ?? {}), now, now]
    );

    const row = this.db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', [id])!;
    return this.mapJobRow(row);
  }

  listJobs(ctx: AccessContext): JobRecord[] {
    const effective = this.requireEffectiveSpaces(ctx, 'jobs:list');
    const { placeholders, params } = this.buildInClause(effective);

    return this.db
      .all<JobRow>(`SELECT * FROM jobs WHERE space_id IN (${placeholders}) ORDER BY run_at ASC`, params)
      .map(this.mapJobRow);
  }

  recordAudit(entry: {
    actorMemberId: string;
    botId?: string | null;
    spaceId?: SpaceId | null;
    action: string;
    outcome: AuditLogEntry['outcome'];
    riskTier?: ActionRiskTier;
    reason?: string;
    metadata?: Record<string, unknown>;
  }): AuditLogEntry {
    const id = `aud_${crypto.randomUUID().slice(0, 8)}`;
    const timestamp = new Date().toISOString();

    this.db.run(
      `INSERT INTO audit_log (id, timestamp, actor_member_id, bot_id, space_id, action, outcome, risk_tier, reason, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        timestamp,
        entry.actorMemberId,
        entry.botId ?? null,
        entry.spaceId ?? null,
        entry.action,
        entry.outcome,
        entry.riskTier ?? 0,
        entry.reason ?? '',
        JSON.stringify(entry.metadata ?? {}),
      ]
    );

    return {
      id,
      timestamp,
      actorMemberId: entry.actorMemberId,
      botId: entry.botId ?? null,
      spaceId: entry.spaceId ?? null,
      action: entry.action,
      outcome: entry.outcome,
      riskTier: entry.riskTier ?? 0,
      reason: entry.reason ?? '',
      metadata: entry.metadata ?? {},
    };
  }

  listAuditLogs(requester: FamilyMember, limit = 50): AuditLogEntry[] {
    if (requester.role !== 'parent') {
      throw new AccessDeniedError('Audit log inspection is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }

    const rows = this.db.all<AuditRow>(
      'SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ?',
      [limit]
    );
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      actorMemberId: row.actor_member_id,
      botId: row.bot_id,
      spaceId: row.space_id,
      action: row.action,
      outcome: row.outcome,
      riskTier: row.risk_tier,
      reason: row.reason,
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    }));
  }

  /**
   * 1-tap rollback for Tier 1 reversible actions recorded in `audit_log`.
   */
  undoAuditAction(
    requester: FamilyMember,
    auditId: string
  ): {
    auditId: string;
    undoneAction: string;
    spaceId: SpaceId | null;
    resourceType: 'memory' | 'item' | 'artifact' | 'calendar_event';
    deletedResourceId: string;
    artifact?: Artifact;
    calendarEvent?: CalendarEvent;
    undoneAt: string;
  } {
    const row = this.db.get<AuditRow>('SELECT * FROM audit_log WHERE id = ?', [auditId]);
    if (!row) {
      throw new Error(`Audit entry "${auditId}" not found.`);
    }

    const alreadyUndone = this.db.get<{ audit_id: string }>(
      'SELECT audit_id FROM audit_undos WHERE audit_id = ?',
      [auditId]
    );
    if (alreadyUndone) {
      throw new Error(`Audit entry "${auditId}" has already been undone.`);
    }

    const permittedSpaces = new Set(resolveMemberPermittedSpaces(requester));
    const isParent = requester.role === 'parent';
    const isActor = requester.id === row.actor_member_id && requester.role !== 'kiosk';
    const hasSpaceAccess = !row.space_id || permittedSpaces.has(row.space_id);

    if ((!isParent && !isActor) || !hasSpaceAccess) {
      this.recordAudit({
        actorMemberId: requester.id,
        botId: row.bot_id,
        spaceId: row.space_id,
        action: 'audit:undo',
        outcome: 'denied',
        riskTier: 1,
        reason: `Member "${requester.id}" is not authorized to undo audit entry "${auditId}".`,
        metadata: { targetAuditId: auditId },
      });
      throw new AccessDeniedError(
        `Member "${requester.id}" is not authorized to undo audit entry "${auditId}".`,
        {
          actorMemberId: requester.id,
          botId: row.bot_id ?? undefined,
          spaceId: row.space_id ?? undefined,
        }
      );
    }

    const metadata = JSON.parse(row.metadata_json) as {
      undo?: {
        kind?:
          | 'delete_memory'
          | 'delete_item'
          | 'remove_artifact_items'
          | 'restore_artifact_item'
          | 'restore_artifact_items'
          | 'delete_artifact'
          | 'delete_calendar_event'
          | 'restore_calendar_event';
        memoryId?: string;
        itemId?: string;
        artifactId?: string;
        eventId?: string;
        itemIds?: string[];
        previousItem?: ChecklistItem;
        previousItems?: ChecklistItem[];
        previousEvent?: CalendarEvent;
        spaceId?: SpaceId;
      };
    };

    const undo = metadata.undo;
    if (!undo || !undo.kind) {
      throw new Error(`Audit entry "${auditId}" does not contain a reversible Tier 1 undo payload.`);
    }

    const targetSpace = undo.spaceId ?? row.space_id;
    let resourceType: 'memory' | 'item' | 'artifact' | 'calendar_event';
    let deletedResourceId: string;
    let updatedArtifact: Artifact | undefined;
    let restoredCalendarEvent: CalendarEvent | undefined;

    if (undo.kind === 'delete_memory' && undo.memoryId) {
      resourceType = 'memory';
      deletedResourceId = undo.memoryId;
      if (targetSpace) {
        this.db.run('DELETE FROM memory_entries WHERE id = ? AND space_id = ?', [
          undo.memoryId,
          targetSpace,
        ]);
      } else {
        this.db.run('DELETE FROM memory_entries WHERE id = ?', [undo.memoryId]);
      }
    } else if (undo.kind === 'delete_item' && undo.itemId) {
      resourceType = 'item';
      deletedResourceId = undo.itemId;
      if (targetSpace) {
        this.db.run('DELETE FROM items WHERE id = ? AND space_id = ?', [
          undo.itemId,
          targetSpace,
        ]);
      } else {
        this.db.run('DELETE FROM items WHERE id = ?', [undo.itemId]);
      }
    } else if (undo.kind === 'delete_artifact' && undo.artifactId) {
      resourceType = 'artifact';
      deletedResourceId = undo.artifactId;
      if (targetSpace) {
        this.db.run('DELETE FROM artifacts WHERE id = ? AND space_id = ?', [
          undo.artifactId,
          targetSpace,
        ]);
      } else {
        this.db.run('DELETE FROM artifacts WHERE id = ?', [undo.artifactId]);
      }
    } else if (
      undo.kind === 'remove_artifact_items' &&
      undo.artifactId &&
      Array.isArray(undo.itemIds)
    ) {
      resourceType = 'artifact';
      deletedResourceId = undo.artifactId;
      const artRow = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [
        undo.artifactId,
      ]);
      if (artRow) {
        const artifact = this.mapArtifactRow(artRow);
        const removeSet = new Set(undo.itemIds);
        const nextItems = (artifact.content.items ?? []).filter((it) => !removeSet.has(it.id));
        const nextContent: ArtifactContent = { ...artifact.content, items: nextItems };
        const nextVersion = artifact.version + 1;
        const now = new Date().toISOString();
        this.db.run(
          `UPDATE artifacts
           SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = NULL, updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(nextContent), nextVersion, requester.id, now, artifact.id]
        );
        updatedArtifact = this.mapArtifactRow(
          this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [artifact.id])!
        );
      }
    } else if (
      undo.kind === 'restore_artifact_item' &&
      undo.artifactId &&
      undo.previousItem
    ) {
      resourceType = 'artifact';
      deletedResourceId = undo.artifactId;
      const artRow = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [
        undo.artifactId,
      ]);
      if (artRow) {
        const artifact = this.mapArtifactRow(artRow);
        const items = [...(artifact.content.items ?? [])];
        const idx = items.findIndex((it) => it.id === undo.previousItem!.id);
        if (idx >= 0) {
          items[idx] = undo.previousItem;
        } else {
          items.push(undo.previousItem);
        }
        const nextContent: ArtifactContent = { ...artifact.content, items };
        const nextVersion = artifact.version + 1;
        const now = new Date().toISOString();
        this.db.run(
          `UPDATE artifacts
           SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = NULL, updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(nextContent), nextVersion, requester.id, now, artifact.id]
        );
        updatedArtifact = this.mapArtifactRow(
          this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [artifact.id])!
        );
      }
    } else if (
      undo.kind === 'restore_artifact_items' &&
      undo.artifactId &&
      Array.isArray(undo.previousItems)
    ) {
      resourceType = 'artifact';
      deletedResourceId = undo.artifactId;
      const artRow = this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [
        undo.artifactId,
      ]);
      if (artRow) {
        const artifact = this.mapArtifactRow(artRow);
        const items = [...(artifact.content.items ?? [])];
        const existingIds = new Set(items.map((it) => it.id));
        for (const prevItem of undo.previousItems) {
          if (!existingIds.has(prevItem.id)) {
            items.push(prevItem);
            existingIds.add(prevItem.id);
          }
        }
        const nextContent: ArtifactContent = { ...artifact.content, items };
        const nextVersion = artifact.version + 1;
        const now = new Date().toISOString();
        this.db.run(
          `UPDATE artifacts
           SET content_json = ?, version = ?, updated_by_member_id = ?, updated_by_bot_id = NULL, updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(nextContent), nextVersion, requester.id, now, artifact.id]
        );
        updatedArtifact = this.mapArtifactRow(
          this.db.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', [artifact.id])!
        );
      }
    } else if (undo.kind === 'delete_calendar_event' && undo.eventId) {
      resourceType = 'calendar_event';
      deletedResourceId = undo.eventId;
      if (targetSpace) {
        this.db.run('DELETE FROM calendar_events WHERE id = ? AND space_id = ?', [
          undo.eventId,
          targetSpace,
        ]);
      } else {
        this.db.run('DELETE FROM calendar_events WHERE id = ?', [undo.eventId]);
      }
    } else if (undo.kind === 'restore_calendar_event' && undo.previousEvent) {
      const prev = undo.previousEvent;
      resourceType = 'calendar_event';
      deletedResourceId = prev.id;
      const now = new Date().toISOString();
      this.db.run(
        `INSERT INTO calendar_events (
          id, space_id, title, description, location, start_at, end_at,
          all_day, member_ids_json, category, source, attenuated,
          created_by_member_id, created_by_bot_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          space_id = excluded.space_id,
          title = excluded.title,
          description = excluded.description,
          location = excluded.location,
          start_at = excluded.start_at,
          end_at = excluded.end_at,
          all_day = excluded.all_day,
          member_ids_json = excluded.member_ids_json,
          category = excluded.category,
          source = excluded.source,
          attenuated = excluded.attenuated,
          updated_at = excluded.updated_at`,
        [
          prev.id,
          prev.spaceId,
          prev.title,
          prev.description ?? null,
          prev.location ?? null,
          prev.startAt,
          prev.endAt,
          prev.allDay ? 1 : 0,
          JSON.stringify(prev.memberIds ?? []),
          prev.category,
          prev.source,
          prev.attenuated ? 1 : 0,
          prev.createdByMemberId,
          prev.createdByBotId ?? null,
          prev.createdAt,
          now,
        ]
      );
      const restoredRow = this.db.get<CalendarEventRow>(
        'SELECT * FROM calendar_events WHERE id = ?',
        [prev.id]
      );
      if (restoredRow) {
        restoredCalendarEvent = this.mapCalendarEventRow(restoredRow);
      }
    } else {
      throw new Error(`Unsupported undo payload kind "${String(undo.kind)}".`);
    }

    const undoneAt = new Date().toISOString();
    this.db.run(
      'INSERT INTO audit_undos (audit_id, undone_by_member_id, undone_at) VALUES (?, ?, ?)',
      [auditId, requester.id, undoneAt]
    );

    this.recordAudit({
      actorMemberId: requester.id,
      botId: row.bot_id,
      spaceId: targetSpace ?? null,
      action: 'audit:undo',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Rolled back Tier 1 action "${row.action}" (${resourceType} ${deletedResourceId}).`,
      metadata: {
        revertedAuditId: auditId,
        resourceType,
        deletedResourceId,
      },
    });

    return {
      auditId,
      undoneAction: row.action,
      spaceId: targetSpace ?? null,
      resourceType,
      deletedResourceId,
      ...(updatedArtifact ? { artifact: updatedArtifact } : {}),
      ...(restoredCalendarEvent ? { calendarEvent: restoredCalendarEvent } : {}),
      undoneAt,
    };
  }

  // ---------------------------------------------------------------------------
  // LLM Token Usage Logging & Per-Bot Summary
  // ---------------------------------------------------------------------------

  recordUsage(input: {
    botId: string;
    memberId: string;
    spaceId: SpaceId;
    provider: LlmProviderName;
    model: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens?: number;
    latencyMs: number;
  }): UsageLogEntry {
    const id = `usg_${crypto.randomUUID().slice(0, 10)}`;
    const timestamp = new Date().toISOString();
    const promptTokens = Math.max(0, Math.round(input.promptTokens));
    const completionTokens = Math.max(0, Math.round(input.completionTokens));
    const totalTokens = Math.max(
      0,
      Math.round(input.totalTokens ?? promptTokens + completionTokens)
    );
    const latencyMs = Math.max(0, Math.round(input.latencyMs));

    this.db.run(
      `INSERT INTO usage_log (id, timestamp, bot_id, member_id, space_id, provider, model, prompt_tokens, completion_tokens, total_tokens, latency_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        timestamp,
        input.botId,
        input.memberId,
        input.spaceId,
        input.provider,
        input.model,
        promptTokens,
        completionTokens,
        totalTokens,
        latencyMs,
      ]
    );

    return {
      id,
      timestamp,
      botId: input.botId,
      memberId: input.memberId,
      spaceId: input.spaceId,
      provider: input.provider,
      model: input.model,
      promptTokens,
      completionTokens,
      totalTokens,
      latencyMs,
    };
  }

  getUsageSummary(requester: FamilyMember): UsageSummaryResponse {
    if (requester.role !== 'parent') {
      throw new AccessDeniedError('Token usage summary is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }

    const rows = this.db.all<{
      bot_id: string;
      provider: string;
      request_count: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    }>(
      `SELECT bot_id, provider,
              COUNT(*) AS request_count,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens
       FROM usage_log
       GROUP BY bot_id, provider
       ORDER BY bot_id ASC`
    );

    const byBot = new Map<string, BotUsageSummary>();
    let totalRequests = 0;
    let totalTokens = 0;

    for (const r of rows) {
      const reqCount = Number(r.request_count);
      const pTok = Number(r.prompt_tokens);
      const cTok = Number(r.completion_tokens);
      const tTok = Number(r.total_tokens);

      totalRequests += reqCount;
      totalTokens += tTok;

      const existing = byBot.get(r.bot_id) ?? {
        botId: r.bot_id,
        requestCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        providers: {},
      };
      existing.requestCount += reqCount;
      existing.promptTokens += pTok;
      existing.completionTokens += cTok;
      existing.totalTokens += tTok;
      existing.providers[r.provider] = (existing.providers[r.provider] ?? 0) + reqCount;
      byBot.set(r.bot_id, existing);
    }

    return {
      totalRequests,
      totalTokens,
      bots: Array.from(byBot.values()),
    };
  }

  // ---------------------------------------------------------------------------
  // Persisted Hub Settings
  // ---------------------------------------------------------------------------

  getHubSetting<T>(key: string, fallback: T): T {
    const row = this.db.get<{ value_json: string }>(
      'SELECT value_json FROM hub_settings WHERE key = ?',
      [key]
    );
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  setHubSetting(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO hub_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [key, JSON.stringify(value), now]
    );
  }

  private mapItemRow(row: ItemRow): HouseholdItem {
    return {
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: row.status,
      spaceId: row.space_id,
      botId: row.bot_id,
      createdByMemberId: row.created_by_member_id,
      assignedMemberId: row.assigned_member_id,
      priority: row.priority,
      needsYou: row.needs_you_json ? (JSON.parse(row.needs_you_json) as NeedsYouAsk) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapMemoryRow(row: MemoryRow): MemoryEntry {
    return {
      id: row.id,
      spaceId: row.space_id,
      botId: row.bot_id,
      createdByMemberId: row.created_by_member_id,
      title: row.title,
      content: row.content,
      tags: JSON.parse(row.tags_json) as string[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapJobRow(row: JobRow): JobRecord {
    return {
      id: row.id,
      spaceId: row.space_id,
      botId: row.bot_id,
      jobType: row.job_type,
      status: row.status,
      runAt: row.run_at,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapArtifactRow(row: ArtifactRow): Artifact {
    return {
      id: row.id,
      spaceId: row.space_id,
      kind: row.kind,
      title: row.title,
      ownerBotId: row.owner_bot_id,
      content: JSON.parse(row.content_json) as ArtifactContent,
      version: Number(row.version),
      updatedByMemberId: row.updated_by_member_id,
      updatedByBotId: row.updated_by_bot_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapCalendarEventRow(row: CalendarEventRow): CalendarEvent {
    return {
      id: row.id,
      spaceId: row.space_id,
      title: row.title,
      ...(row.description !== null ? { description: row.description } : {}),
      ...(row.location !== null ? { location: row.location } : {}),
      startAt: row.start_at,
      endAt: row.end_at,
      allDay: row.all_day === 1,
      memberIds: JSON.parse(row.member_ids_json) as string[],
      category: row.category,
      source: row.source,
      ...(row.attenuated === 1 ? { attenuated: true } : {}),
      createdByMemberId: row.created_by_member_id,
      ...(row.created_by_bot_id !== null ? { createdByBotId: row.created_by_bot_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
