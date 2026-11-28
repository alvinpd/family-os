import crypto from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_MEMBERS,
  DEFAULT_SPACES,
  canHandoffOnBehalfOf,
  canMemberApproveAsk,
  computeEffectiveSpaces,
  isNeedsYouAskResolved,
  type AccessContext,
  type ActionRiskTier,
  type AuditLogEntry,
  type BotManifest,
  type ChatMessage,
  type FamilyMember,
  type HouseholdItem,
  type InterBotEnvelope,
  type ItemComment,
  type ItemStatus,
  type JobRecord,
  type MemoryEntry,
  type NeedsYouAsk,
  type PolicyDecision,
  type Space,
  type SpaceId,
} from '@family-orca/shared';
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

    this.recordAudit({
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      spaceId: targetSpace,
      action: 'items:create',
      outcome: input.needsYou ? 'pending_approval' : 'allowed',
      riskTier: input.needsYou?.riskTier ?? 1,
      reason: `Created item "${input.title}" (${status}).`,
      metadata: { itemId: id },
    });

    return this.getItem(ctx, id)!;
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
    const now = new Date().toISOString();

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

    this.recordAudit({
      actorMemberId: ctx.member.id,
      botId: ctx.bot.id,
      spaceId: targetSpace,
      action: 'memory:create',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Stored memory "${input.title}" in "${targetSpace}".`,
      metadata: { memoryId: id },
    });

    const row = this.db.get<MemoryRow>('SELECT * FROM memory_entries WHERE id = ?', [id])!;
    return this.mapMemoryRow(row);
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
}
