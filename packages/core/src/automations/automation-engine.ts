import crypto from 'node:crypto';
import {
  AutomationCreateInputSchema,
  AutomationUpdateInputSchema,
  computeEffectiveSpaces,
  resolveMemberPermittedSpaces,
  type Automation,
  type AutomationCreateInput,
  type AutomationKind,
  type AutomationRun,
  type AutomationTriggeredBy,
  type AutomationUpdateInput,
  type FamilyMember,
  type HubEventName,
  type RealtimeEventType,
  type SpaceId,
} from '@family-os/shared';
import type { BotChatResult } from '../bots/bot-runner.js';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import { matchesCron } from './cron-evaluator.js';
import type { HubEventBus, HubEventPayloadMap } from './event-bus.js';

export interface AutomationBotExecutor {
  runChat(input: {
    member: FamilyMember;
    botId: string;
    activeSpace: SpaceId;
    content: string;
  }): Promise<BotChatResult>;
}

export interface AutomationEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

interface AutomationRow {
  id: string;
  kind: AutomationKind;
  bot_id: string;
  space_id: SpaceId;
  created_by_member_id: string;
  name: string;
  trigger_event: HubEventName | null;
  cron_expr: string | null;
  deadline_at: string | null;
  prompt: string;
  enabled: number;
  once: number;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AutomationRunRow {
  id: string;
  automation_id: string;
  bot_id: string;
  space_id: SpaceId;
  triggered_by: AutomationTriggeredBy;
  event_name: string | null;
  status: AutomationRun['status'];
  output: string;
  metadata_json: string;
  started_at: string;
  completed_at: string | null;
}

/**
 * Proactive Automations, Deadline Waits (`--once --by`) & Cron Evaluator.
 *
 * - Subscribes to `HubEventBus` for `event` and `wait` triggers.
 * - Executes `wait` automations on EITHER matching event OR `deadlineAt` expiry (never both).
 * - Evaluates recurring `cron` automations via `tick(now)`.
 * - Executes bots strictly under `createdByMemberId`'s `EffectiveSpaces` without privilege escalation.
 */
export class AutomationEngine {
  private readonly unsubscribeBus: () => void;
  private backupExecutor?: (
    actor: FamilyMember
  ) => Promise<{ output: string; metadata: Record<string, unknown> }>;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly botLoader: BotWorkspaceLoader,
    private readonly botRunner: AutomationBotExecutor,
    eventBus: HubEventBus,
    private readonly eventSink?: AutomationEventSink
  ) {
    this.unsubscribeBus = eventBus.onAny(async (eventName, payload) => {
      await this.handleEvent(eventName, payload);
    });
  }

  attachBackupExecutor(
    executor: (
      actor: FamilyMember
    ) => Promise<{ output: string; metadata: Record<string, unknown> }>
  ): void {
    this.backupExecutor = executor;
  }

  dispose(): void {
    this.unsubscribeBus();
  }

  listAutomations(member: FamilyMember, spaceId?: SpaceId): Automation[] {
    let permitted = resolveMemberPermittedSpaces(member);
    if (spaceId) {
      if (!permitted.includes(spaceId)) {
        throw new AccessDeniedError(
          `Member "${member.id}" (${member.role}) cannot list automations in "${spaceId}".`,
          { actorMemberId: member.id, spaceId }
        );
      }
      permitted = [spaceId];
    }

    if (permitted.length === 0) return [];
    const placeholders = permitted.map(() => '?').join(', ');
    const rows = this.db.all<AutomationRow>(
      `SELECT * FROM automations WHERE space_id IN (${placeholders}) ORDER BY created_at DESC`,
      permitted
    );
    return rows.map((r) => this.mapAutomationRow(r));
  }

  getAutomation(member: FamilyMember, id: string): Automation {
    const row = this.db.get<AutomationRow>('SELECT * FROM automations WHERE id = ?', [id]);
    if (!row) {
      throw new NotFoundError(`Automation "${id}" not found.`);
    }
    const permitted = resolveMemberPermittedSpaces(member);
    if (!permitted.includes(row.space_id)) {
      throw new AccessDeniedError(
        `Member "${member.id}" (${member.role}) cannot access automation "${id}" in "${row.space_id}".`,
        { actorMemberId: member.id, spaceId: row.space_id }
      );
    }
    return this.mapAutomationRow(row);
  }

  createAutomation(member: FamilyMember, rawInput: AutomationCreateInput): Automation {
    if (member.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profiles cannot create automations.', {
        actorMemberId: member.id,
        spaceId: rawInput.spaceId,
      });
    }

    const input = AutomationCreateInputSchema.parse(rawInput);
    const bot = this.botLoader.loadBot(input.botId).manifest;
    const effective = computeEffectiveSpaces({
      member,
      bot,
      activeSpace: input.spaceId,
    });
    if (effective.length === 0) {
      throw new AccessDeniedError(
        `Member "${member.id}" cannot create automation for bot "${input.botId}" in "${input.spaceId}".`,
        { actorMemberId: member.id, botId: input.botId, spaceId: input.spaceId }
      );
    }

    if (input.kind === 'event' && !input.triggerEvent) {
      throw new Error('Event automations require a triggerEvent.');
    }
    if (input.kind === 'cron' && !input.cronExpr) {
      throw new Error('Cron automations require a cronExpr.');
    }
    if (input.kind === 'wait' && !input.triggerEvent && !input.deadlineAt) {
      throw new Error('Wait automations require triggerEvent and/or deadlineAt.');
    }

    const id = `auto_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const once = input.kind === 'wait' ? (input.once ?? true) : (input.once ?? false);

    this.db.run(
      `INSERT INTO automations (
        id, kind, bot_id, space_id, created_by_member_id, name,
        trigger_event, cron_expr, deadline_at, prompt, enabled, once,
        last_run_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        id,
        input.kind,
        input.botId,
        input.spaceId,
        member.id,
        input.name.trim(),
        input.triggerEvent ?? null,
        input.cronExpr ?? null,
        input.deadlineAt ?? null,
        input.prompt.trim(),
        input.enabled ? 1 : 0,
        once ? 1 : 0,
        now,
        now,
      ]
    );

    this.repository.recordAudit({
      actorMemberId: member.id,
      botId: input.botId,
      spaceId: input.spaceId,
      action: 'automation:create',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Created ${input.kind} automation "${input.name}" in "${input.spaceId}".`,
      metadata: { automationId: id, kind: input.kind, once },
    });

    return this.getAutomation(member, id);
  }

  updateAutomation(
    member: FamilyMember,
    id: string,
    rawPatch: AutomationUpdateInput
  ): Automation {
    const existing = this.getAutomation(member, id);
    if (member.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profiles cannot modify automations.', {
        actorMemberId: member.id,
        spaceId: existing.spaceId,
      });
    }
    if (existing.spaceId === 'family:parents' && member.role !== 'parent') {
      throw new AccessDeniedError('Only parents may modify family:parents automations.', {
        actorMemberId: member.id,
        spaceId: existing.spaceId,
      });
    }

    const patch = AutomationUpdateInputSchema.parse(rawPatch);
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE automations
       SET name = ?, trigger_event = ?, cron_expr = ?, deadline_at = ?,
           prompt = ?, enabled = ?, once = ?, updated_at = ?
       WHERE id = ? AND space_id = ?`,
      [
        patch.name ?? existing.name,
        patch.triggerEvent !== undefined ? patch.triggerEvent : (existing.triggerEvent ?? null),
        patch.cronExpr !== undefined ? patch.cronExpr : (existing.cronExpr ?? null),
        patch.deadlineAt !== undefined ? patch.deadlineAt : (existing.deadlineAt ?? null),
        patch.prompt ?? existing.prompt,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.once !== undefined ? (patch.once ? 1 : 0) : existing.once ? 1 : 0,
        now,
        id,
        existing.spaceId,
      ]
    );

    return this.getAutomation(member, id);
  }

  deleteAutomation(member: FamilyMember, id: string): boolean {
    const existing = this.getAutomation(member, id);
    if (member.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profiles cannot delete automations.', {
        actorMemberId: member.id,
        spaceId: existing.spaceId,
      });
    }
    if (existing.spaceId === 'family:parents' && member.role !== 'parent') {
      throw new AccessDeniedError('Only parents may delete family:parents automations.', {
        actorMemberId: member.id,
        spaceId: existing.spaceId,
      });
    }

    const res = this.db.run('DELETE FROM automations WHERE id = ? AND space_id = ?', [
      id,
      existing.spaceId,
    ]);
    return Number(res.changes) > 0;
  }

  listRuns(member: FamilyMember, automationId?: string, limit = 50): AutomationRun[] {
    const permitted = resolveMemberPermittedSpaces(member);
    if (permitted.length === 0) return [];
    const placeholders = permitted.map(() => '?').join(', ');

    if (automationId) {
      const rows = this.db.all<AutomationRunRow>(
        `SELECT * FROM automation_runs
         WHERE automation_id = ? AND space_id IN (${placeholders})
         ORDER BY started_at DESC
         LIMIT ?`,
        [automationId, ...permitted, limit]
      );
      return rows.map((r) => this.mapRunRow(r));
    }

    const rows = this.db.all<AutomationRunRow>(
      `SELECT * FROM automation_runs
       WHERE space_id IN (${placeholders})
       ORDER BY started_at DESC
       LIMIT ?`,
      [...permitted, limit]
    );
    return rows.map((r) => this.mapRunRow(r));
  }

  async triggerManual(member: FamilyMember, id: string): Promise<AutomationRun> {
    const auto = this.getAutomation(member, id);
    if (member.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profiles cannot manually trigger automations.', {
        actorMemberId: member.id,
        spaceId: auto.spaceId,
      });
    }
    const bot = this.botLoader.loadBot(auto.botId).manifest;
    const effective = computeEffectiveSpaces({
      member,
      bot,
      activeSpace: auto.spaceId,
    });
    if (effective.length === 0) {
      throw new AccessDeniedError(
        `Member "${member.id}" cannot trigger automation "${id}" in "${auto.spaceId}".`,
        { actorMemberId: member.id, botId: auto.botId, spaceId: auto.spaceId }
      );
    }

    const row = this.db.get<AutomationRow>('SELECT * FROM automations WHERE id = ?', [id])!;
    return this.executeAutomationRow(row, 'manual', null, {
      triggered_by: 'manual',
      triggeredByMemberId: member.id,
    }, member);
  }

  async handleEvent<K extends HubEventName>(
    eventName: K,
    payload: HubEventPayloadMap[K]
  ): Promise<AutomationRun[]> {
    const payloadSpace =
      'spaceId' in payload && typeof payload.spaceId === 'string'
        ? (payload.spaceId as SpaceId)
        : undefined;

    const candidates = payloadSpace
      ? this.db.all<AutomationRow>(
          `SELECT * FROM automations
           WHERE enabled = 1
             AND kind IN ('event', 'wait')
             AND trigger_event = ?
             AND space_id = ?`,
          [eventName, payloadSpace]
        )
      : this.db.all<AutomationRow>(
          `SELECT * FROM automations
           WHERE enabled = 1
             AND kind IN ('event', 'wait')
             AND trigger_event = ?`,
          [eventName]
        );

    const runs: AutomationRun[] = [];
    for (const row of candidates) {
      if (row.once === 1 || row.kind === 'wait') {
        const disabled = this.db.run(
          `UPDATE automations SET enabled = 0, updated_at = ? WHERE id = ? AND enabled = 1`,
          [new Date().toISOString(), row.id]
        );
        if (Number(disabled.changes) === 0) {
          continue;
        }
      }

      const run = await this.executeAutomationRow(row, 'event', eventName, {
        triggered_by: 'event',
        eventName,
        payload,
      });
      runs.push(run);
    }

    return runs;
  }

  async tick(now: Date = new Date()): Promise<AutomationRun[]> {
    const nowIso = now.toISOString();
    const runs: AutomationRun[] = [];

    // 1. Expired deadline waits (`kind = 'wait'`)
    const expiredWaits = this.db.all<AutomationRow>(
      `SELECT * FROM automations
       WHERE enabled = 1
         AND kind = 'wait'
         AND deadline_at IS NOT NULL
         AND deadline_at <= ?`,
      [nowIso]
    );

    for (const row of expiredWaits) {
      const disabled = this.db.run(
        `UPDATE automations SET enabled = 0, updated_at = ? WHERE id = ? AND enabled = 1`,
        [nowIso, row.id]
      );
      if (Number(disabled.changes) === 0) {
        continue;
      }

      const run = await this.executeAutomationRow(
        row,
        'deadline',
        row.trigger_event,
        {
          triggered_by: 'deadline',
          deadlineAt: row.deadline_at,
          tickAt: nowIso,
        },
        undefined,
        nowIso
      );
      runs.push(run);
    }

    // 2. Recurring cron schedules (`kind = 'cron'`)
    const cronRows = this.db.all<AutomationRow>(
      `SELECT * FROM automations
       WHERE enabled = 1
         AND kind = 'cron'
         AND cron_expr IS NOT NULL`,
      []
    );

    for (const row of cronRows) {
      if (!row.cron_expr || !matchesCron(row.cron_expr, now, row.last_run_at)) {
        continue;
      }

      if (row.once === 1) {
        this.db.run(`UPDATE automations SET enabled = 0, updated_at = ? WHERE id = ?`, [
          nowIso,
          row.id,
        ]);
      }

      const run = await this.executeAutomationRow(
        row,
        'cron',
        null,
        {
          triggered_by: 'cron',
          cronExpr: row.cron_expr,
          tickAt: nowIso,
        },
        undefined,
        nowIso
      );
      runs.push(run);
    }

    return runs;
  }

  private async executeAutomationRow(
    row: AutomationRow,
    triggeredBy: AutomationTriggeredBy,
    eventName: string | null,
    metadata: Record<string, unknown>,
    actorOverride?: FamilyMember,
    effectiveNowIso?: string
  ): Promise<AutomationRun> {
    const runId = `run_${crypto.randomUUID().slice(0, 10)}`;
    const startedAt = new Date().toISOString();
    const actor = actorOverride ?? this.repository.getMember(row.created_by_member_id);

    let status: AutomationRun['status'] = 'failed';
    let output = '';
    const extraMeta: Record<string, unknown> = {};

    try {
      if (!actor) {
        status = 'skipped';
        output = `Automation owner "${row.created_by_member_id}" not found.`;
      } else if (row.prompt.startsWith('[SYSTEM:ENCRYPTED_BACKUP]')) {
        if (actor.role !== 'parent') {
          status = 'skipped';
          output = 'Scheduled encrypted backup requires a parent owner.';
        } else if (!this.backupExecutor) {
          status = 'failed';
          output = 'Backup executor is not attached to AutomationEngine.';
        } else {
          const backupRes = await this.backupExecutor(actor);
          status = 'succeeded';
          output = backupRes.output;
          Object.assign(extraMeta, backupRes.metadata);
        }
      } else {
        const bot = this.botLoader.loadBot(row.bot_id).manifest;
        const effective = computeEffectiveSpaces({
          member: actor,
          bot,
          activeSpace: row.space_id,
        });

        if (effective.length === 0) {
          status = 'skipped';
          output = `EffectiveSpaces empty for "${actor.id}" on bot "${row.bot_id}" in "${row.space_id}".`;
        } else {
          const promptWithMeta = `[Automation: ${row.name} | triggered_by=${triggeredBy}${eventName ? ` | event=${eventName}` : ''}]\n${row.prompt}`;
          const result = await this.botRunner.runChat({
            member: actor,
            botId: row.bot_id,
            activeSpace: row.space_id,
            content: promptWithMeta,
          });
          status = 'succeeded';
          output = result.botReply.content;
        }
      }
    } catch (err) {
      status = 'failed';
      output = err instanceof Error ? err.message : 'Automation execution failed.';
    }

    const completedAt = new Date().toISOString();
    const lastRunAtIso = effectiveNowIso ?? completedAt;
    const mergedMetadata = { ...metadata, ...extraMeta };
    this.db.run(
      `INSERT INTO automation_runs (
        id, automation_id, bot_id, space_id, triggered_by, event_name,
        status, output, metadata_json, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        row.id,
        row.bot_id,
        row.space_id,
        triggeredBy,
        eventName,
        status,
        output,
        JSON.stringify(mergedMetadata),
        startedAt,
        completedAt,
      ]
    );

    this.db.run(`UPDATE automations SET last_run_at = ?, updated_at = ? WHERE id = ?`, [
      lastRunAtIso,
      completedAt,
      row.id,
    ]);

    this.repository.recordAudit({
      actorMemberId: actor?.id ?? row.created_by_member_id,
      botId: row.bot_id,
      spaceId: row.space_id,
      action: `automation:run:${triggeredBy}`,
      outcome: status === 'succeeded' ? 'allowed' : 'error',
      riskTier: 1,
      reason: `Automation "${row.name}" (${row.id}) ${status} (triggered_by=${triggeredBy}).`,
      metadata: { runId, automationId: row.id, triggeredBy, eventName },
    });

    const run = this.mapRunRow(
      this.db.get<AutomationRunRow>('SELECT * FROM automation_runs WHERE id = ?', [runId])!
    );

    this.eventSink?.emitSpaceEvent({
      type: 'automation.triggered',
      spaceId: row.space_id,
      payload: {
        automationId: row.id,
        name: row.name,
        kind: row.kind,
        triggeredBy,
        run,
      },
    });

    return run;
  }

  private mapAutomationRow(row: AutomationRow): Automation {
    return {
      id: row.id,
      kind: row.kind,
      botId: row.bot_id,
      spaceId: row.space_id,
      createdByMemberId: row.created_by_member_id,
      name: row.name,
      triggerEvent: row.trigger_event,
      cronExpr: row.cron_expr,
      deadlineAt: row.deadline_at,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      once: row.once === 1,
      lastRunAt: row.last_run_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapRunRow(row: AutomationRunRow): AutomationRun {
    return {
      id: row.id,
      automationId: row.automation_id,
      botId: row.bot_id,
      spaceId: row.space_id,
      triggeredBy: row.triggered_by,
      eventName: row.event_name,
      status: row.status,
      output: row.output,
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      startedAt: row.started_at,
      completedAt: row.completed_at,
    };
  }
}
