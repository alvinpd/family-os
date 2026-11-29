import crypto from 'node:crypto';
import {
  resolveMemberPermittedSpaces,
  type ArtifactUpdateSummary,
  type CalendarUpdateSummary,
  type ChatMessage,
  type FamilyMember,
  type InterBotEnvelope,
  type InterBotMessageKind,
  type InterBotMessageRecord,
  type ItemComment,
  type PolicyDecision,
  type RealtimeEventType,
  type SpaceId,
  type UndoableActionRef,
} from '@family-os/shared';
import type { BotChatResult } from '../bots/bot-runner.js';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';

export interface OrchestratorBotExecutor {
  runChat(input: {
    member: FamilyMember;
    botId: string;
    activeSpace: SpaceId;
    content: string;
    handoffDepth?: number;
  }): Promise<BotChatResult>;
}

export interface OrchestratorEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

interface InterBotMessageRow {
  id: string;
  from_bot_id: string;
  to_bot_id: string;
  on_behalf_of_member_id: string;
  space_id: SpaceId;
  kind: InterBotMessageKind;
  subject: string;
  body: string;
  item_id: string | null;
  depth: number;
  status: InterBotMessageRecord['status'];
  response_body: string | null;
  created_at: string;
}

export interface InterBotSendInput {
  fromBotId: string;
  toBotId: string;
  onBehalfOfMemberId: string;
  spaceId: SpaceId;
  kind?: InterBotMessageKind;
  subject: string;
  body: string;
  itemId?: string | null;
  depth?: number;
}

export interface InterBotSendResult {
  message: InterBotMessageRecord;
  decision: PolicyDecision;
  botReply: ChatMessage;
  itemComment?: ItemComment;
  artifactUpdates?: ArtifactUpdateSummary[];
  calendarUpdates?: CalendarUpdateSummary[];
  undoableActions?: UndoableActionRef[];
}

/**
 * ACL-Propagating Inter-Bot Orchestrator.
 *
 * Enforces `canHandoffOnBehalfOf(envelope, fromBot, toBot, originatingMember)` BEFORE executing
 * the target bot, propagates `on_behalf_of` + incremented hop `depth`, runs the target bot under
 * the intersected clearance of `(originatingMember, toBot, spaceId)`, updates linked items, and
 * emits space-isolated WebSocket events.
 */
export class InterBotOrchestrator {
  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly botLoader: BotWorkspaceLoader,
    private readonly botRunner: OrchestratorBotExecutor,
    private readonly eventSink?: OrchestratorEventSink
  ) {}

  async send(input: InterBotSendInput): Promise<InterBotSendResult> {
    const member = this.repository.getMember(input.onBehalfOfMemberId);
    if (!member) {
      throw new NotFoundError(`Originating member "${input.onBehalfOfMemberId}" not found.`);
    }

    const fromBot = this.botLoader.loadBot(input.fromBotId).manifest;
    const toBot = this.botLoader.loadBot(input.toBotId).manifest;
    const depth = input.depth ?? 1;
    const kind: InterBotMessageKind = input.kind ?? 'handoff';
    const id = `ibm_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    if (fromBot.id === toBot.id) {
      const reason = `Self-handoff loop "${fromBot.id} -> ${toBot.id}" is denied.`;
      this.insertMessage({
        id,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        onBehalfOfMemberId: member.id,
        spaceId: input.spaceId,
        kind,
        subject: input.subject,
        body: input.body,
        itemId: input.itemId ?? null,
        depth,
        status: 'denied',
        responseBody: reason,
        createdAt: now,
      });
      throw new AccessDeniedError(reason, {
        actorMemberId: member.id,
        botId: toBot.id,
        spaceId: input.spaceId,
      });
    }

    const envelope: InterBotEnvelope = {
      id,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      on_behalf_of: member.id,
      activeSpace: input.spaceId,
      depth,
      intent: input.subject,
      payload: {
        body: input.body,
        itemId: input.itemId ?? null,
      },
      createdAt: now,
    };

    const decision = this.repository.attemptInterBotHandoff(
      envelope,
      fromBot,
      toBot,
      member
    );

    if (!decision.allowed) {
      this.insertMessage({
        id,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        onBehalfOfMemberId: member.id,
        spaceId: input.spaceId,
        kind,
        subject: input.subject,
        body: input.body,
        itemId: input.itemId ?? null,
        depth,
        status: 'denied',
        responseBody: decision.reason,
        createdAt: now,
      });

      throw new AccessDeniedError(decision.reason, {
        actorMemberId: member.id,
        botId: toBot.id,
        spaceId: input.spaceId,
      });
    }

    try {
      const prompt = `[Inter-bot ${kind} from ${fromBot.id} on behalf of ${member.displayName} (${member.id}) · depth=${depth}] ${input.subject}\n${input.body}`;
      const result = await this.botRunner.runChat({
        member,
        botId: toBot.id,
        activeSpace: input.spaceId,
        content: prompt,
        handoffDepth: depth,
      });

      let itemComment: ItemComment | undefined;
      if (input.itemId) {
        const targetCtx = {
          member,
          bot: toBot,
          activeSpace: input.spaceId,
        };
        const linkedItem = this.repository.getItem(targetCtx, input.itemId);
        if (linkedItem) {
          itemComment = this.repository.addItemComment(
            targetCtx,
            input.itemId,
            `[${fromBot.id} → ${toBot.id} (${input.subject})] ${result.botReply.content}`,
            'bot'
          );
          this.eventSink?.emitSpaceEvent({
            type: 'item.updated',
            spaceId: input.spaceId,
            payload: { action: 'commented', itemId: input.itemId, comment: itemComment },
          });
        }
      }

      const record = this.insertMessage({
        id,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        onBehalfOfMemberId: member.id,
        spaceId: input.spaceId,
        kind,
        subject: input.subject,
        body: input.body,
        itemId: input.itemId ?? null,
        depth,
        status: 'completed',
        responseBody: result.botReply.content,
        createdAt: now,
      });

      this.eventSink?.emitSpaceEvent({
        type: 'orchestration.message',
        spaceId: input.spaceId,
        payload: { message: record, itemComment },
      });

      return {
        message: record,
        decision,
        botReply: result.botReply,
        itemComment,
        artifactUpdates: result.artifactUpdates,
        calendarUpdates: result.calendarUpdates,
        undoableActions: result.undoableActions,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Inter-bot execution failed.';
      this.insertMessage({
        id,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        onBehalfOfMemberId: member.id,
        spaceId: input.spaceId,
        kind,
        subject: input.subject,
        body: input.body,
        itemId: input.itemId ?? null,
        depth,
        status: err instanceof AccessDeniedError ? 'denied' : 'failed',
        responseBody: reason,
        createdAt: now,
      });
      throw err;
    }
  }

  listMessages(
    member: FamilyMember,
    spaceId?: SpaceId,
    limit = 50
  ): InterBotMessageRecord[] {
    let permitted = resolveMemberPermittedSpaces(member);
    if (spaceId) {
      if (!permitted.includes(spaceId)) {
        throw new AccessDeniedError(
          `Member "${member.id}" (${member.role}) cannot view orchestration messages in "${spaceId}".`,
          { actorMemberId: member.id, spaceId }
        );
      }
      permitted = [spaceId];
    }

    if (permitted.length === 0) return [];
    const placeholders = permitted.map(() => '?').join(', ');
    const rows = this.db.all<InterBotMessageRow>(
      `SELECT * FROM inter_bot_messages
       WHERE space_id IN (${placeholders})
       ORDER BY created_at DESC
       LIMIT ?`,
      [...permitted, limit]
    );
    return rows.map((r) => this.mapRow(r));
  }

  private insertMessage(record: InterBotMessageRecord): InterBotMessageRecord {
    this.db.run(
      `INSERT INTO inter_bot_messages (
        id, from_bot_id, to_bot_id, on_behalf_of_member_id, space_id, kind,
        subject, body, item_id, depth, status, response_body, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.fromBotId,
        record.toBotId,
        record.onBehalfOfMemberId,
        record.spaceId,
        record.kind,
        record.subject,
        record.body,
        record.itemId ?? null,
        record.depth,
        record.status,
        record.responseBody ?? null,
        record.createdAt,
      ]
    );
    return record;
  }

  private mapRow(row: InterBotMessageRow): InterBotMessageRecord {
    return {
      id: row.id,
      fromBotId: row.from_bot_id,
      toBotId: row.to_bot_id,
      onBehalfOfMemberId: row.on_behalf_of_member_id,
      spaceId: row.space_id,
      kind: row.kind,
      subject: row.subject,
      body: row.body,
      itemId: row.item_id,
      depth: Number(row.depth),
      status: row.status,
      responseBody: row.response_body,
      createdAt: row.created_at,
    };
  }
}
