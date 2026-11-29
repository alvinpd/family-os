import crypto from 'node:crypto';
import type {
  AccessContext,
  ArtifactContent,
  Chore,
  FamilyMember,
  KioskDashboard,
  KioskElevationStatus,
  RealtimeEventType,
  SpaceId,
} from '@family-os/shared';
import type { BotWorkspaceLoader } from '../bots/workspace-loader.js';
import type { ConnectorGateway } from '../connectors/connector-gateway.js';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { PinAuthManager } from '../security/pin-auth-manager.js';

interface ChoreRow {
  id: string;
  space_id: SpaceId;
  title: string;
  assigned_member_id: string;
  completed: number;
  completed_at: string | null;
  completed_by_member_id: string | null;
  due_date: string | null;
  points: number;
  created_at: string;
  updated_at: string;
}

export interface KioskEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

const DEFAULT_ELEVATION_MS = 300_000; // 5 minutes

/**
 * Kitchen Kiosk Mode & Shared Chores Manager.
 *
 * Security invariants:
 * - Strictly reads ONLY `family:shared` rows — never caches or accesses `family:parents`,
 *   `kids:study`, or any `member:<id>:private` data.
 * - Avatar tap allows a child to check off their own chores (Tier 1 reversible).
 * - Parent PIN elevation creates a time-limited token (default 5 min) that automatically
 *   expires back to `family:shared` clearance and writes audit entries.
 */
export class KioskManager {
  private readonly clock: () => Date;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly pinAuthManager: PinAuthManager,
    private readonly botLoader?: BotWorkspaceLoader,
    private readonly connectorGateway?: ConnectorGateway,
    private readonly eventSink?: KioskEventSink,
    options?: { clock?: () => Date }
  ) {
    this.clock = options?.clock ?? (() => new Date());
  }

  private now(override?: Date): Date {
    return override ?? this.clock();
  }

  seedDefaultKioskDataIfEmpty(): void {
    const existing = this.db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM chores WHERE space_id = 'family:shared'"
    );
    const mom = this.repository.getMember('mom');
    const leo = this.repository.getMember('leo');
    const maya = this.repository.getMember('maya');
    if (!mom) return;

    if (Number(existing?.cnt ?? 0) === 0) {
      if (leo) {
        this.createChore(mom, { title: 'Feed the dog & refill water bowl', assignedMemberId: leo.id, points: 2 });
        this.createChore(mom, { title: 'Pack soccer water bottle & cleats', assignedMemberId: leo.id, points: 1 });
      }
      if (maya) {
        this.createChore(mom, { title: 'Empty dishwasher before dinner', assignedMemberId: maya.id, points: 2 });
        this.createChore(mom, { title: 'Set table for tonight', assignedMemberId: maya.id, points: 1 });
      }
    }

    const bots = this.botLoader?.getManifestMap();
    const homeChef = bots?.get('home-chef');
    if (homeChef) {
      const ctx: AccessContext = { member: mom, bot: homeChef, activeSpace: 'family:shared' };
      const sharedMemories = this.repository.listMemoryEntries(ctx);
      if (!sharedMemories.some((m) => m.tags.includes('dinner'))) {
        this.repository.addMemoryEntry(ctx, {
          title: 'Tonight Dinner Plan: Sheet-Pan Lemon Herb Chicken & Veggies',
          content: 'Ready at 6:15 PM · Nut-free, served with roasted broccoli and rice.',
          tags: ['dinner', 'meals'],
        });
      }
    }
  }

  listChores(member: FamilyMember, options?: { assignedMemberId?: string }): Chore[] {
    const permitted = new Set(member.role === 'kiosk' ? ['family:shared'] : member.allowedSpaces);
    if (!permitted.has('family:shared')) {
      throw new AccessDeniedError('Member cannot access family:shared chores.', {
        actorMemberId: member.id,
        spaceId: 'family:shared',
      });
    }

    let sql = "SELECT * FROM chores WHERE space_id = 'family:shared'";
    const params: string[] = [];
    if (options?.assignedMemberId) {
      sql += ' AND assigned_member_id = ?';
      params.push(options.assignedMemberId);
    }
    sql += ' ORDER BY completed ASC, created_at ASC';

    return this.db.all<ChoreRow>(sql, params).map((r) => this.mapChoreRow(r));
  }

  createChore(
    actor: FamilyMember,
    input: {
      title: string;
      assignedMemberId: string;
      dueDate?: string | null;
      points?: number;
    }
  ): Chore {
    if (actor.role === 'kiosk') {
      throw new AccessDeniedError('Un-elevated kiosk cannot create new chores.', {
        actorMemberId: actor.id,
        spaceId: 'family:shared',
      });
    }
    if (!actor.allowedSpaces.includes('family:shared')) {
      throw new AccessDeniedError('Cannot create chore outside family:shared.', {
        actorMemberId: actor.id,
        spaceId: 'family:shared',
      });
    }

    const assignee = this.repository.getMember(input.assignedMemberId);
    if (!assignee) {
      throw new NotFoundError(`Assigned member "${input.assignedMemberId}" not found.`);
    }

    const id = `chr_${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = this.now().toISOString();
    const title = input.title.trim();
    if (!title) {
      throw new Error('Chore title is required.');
    }

    this.db.run(
      `INSERT INTO chores (
        id, space_id, title, assigned_member_id, completed,
        completed_at, completed_by_member_id, due_date, points, created_at, updated_at
      ) VALUES (?, 'family:shared', ?, ?, 0, NULL, NULL, ?, ?, ?, ?)`,
      [
        id,
        title,
        assignee.id,
        input.dueDate ?? null,
        Math.max(0, Math.round(input.points ?? 1)),
        nowIso,
        nowIso,
      ]
    );

    this.repository.recordAudit({
      actorMemberId: actor.id,
      spaceId: 'family:shared',
      action: 'chores:create',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Created shared chore "${title}" for "${assignee.id}".`,
      metadata: { choreId: id, assignedMemberId: assignee.id },
    });

    const created = this.mapChoreRow(
      this.db.get<ChoreRow>('SELECT * FROM chores WHERE id = ?', [id])!
    );
    this.eventSink?.emitSpaceEvent({
      type: 'chore.updated',
      spaceId: 'family:shared',
      payload: { action: 'created', chore: created },
    });
    return created;
  }

  /**
   * Tier 1 chore check-off (including avatar tap in Kitchen Kiosk mode).
   */
  toggleChore(
    actor: FamilyMember,
    choreId: string,
    options?: { avatarMemberId?: string; completed?: boolean }
  ): Chore {
    const row = this.db.get<ChoreRow>(
      "SELECT * FROM chores WHERE id = ? AND space_id = 'family:shared'",
      [choreId]
    );
    if (!row) {
      throw new NotFoundError(`Shared chore "${choreId}" not found.`);
    }

    let actorLabel = actor.id;
    if (actor.role === 'kiosk') {
      if (!options?.avatarMemberId || options.avatarMemberId !== row.assigned_member_id) {
        this.repository.recordAudit({
          actorMemberId: actor.id,
          spaceId: 'family:shared',
          action: 'kiosk:chore:toggle',
          outcome: 'denied',
          riskTier: 1,
          reason: `Kiosk avatar "${options?.avatarMemberId ?? 'none'}" cannot toggle chore assigned to "${row.assigned_member_id}".`,
          metadata: { choreId, avatarMemberId: options?.avatarMemberId ?? null },
        });
        throw new AccessDeniedError(
          'Tap your own avatar to check off your assigned chores.',
          { actorMemberId: actor.id, spaceId: 'family:shared' }
        );
      }
      actorLabel = options.avatarMemberId;
    } else if (actor.role !== 'parent' && actor.id !== row.assigned_member_id) {
      throw new AccessDeniedError('Members may only check off their own chores.', {
        actorMemberId: actor.id,
        spaceId: 'family:shared',
      });
    }

    const nextCompleted =
      options?.completed !== undefined ? options.completed : row.completed !== 1;
    const nowIso = this.now().toISOString();

    this.db.run(
      `UPDATE chores
       SET completed = ?, completed_at = ?, completed_by_member_id = ?, updated_at = ?
       WHERE id = ? AND space_id = 'family:shared'`,
      [
        nextCompleted ? 1 : 0,
        nextCompleted ? nowIso : null,
        nextCompleted ? actorLabel : null,
        nowIso,
        choreId,
      ]
    );

    this.repository.recordAudit({
      actorMemberId: actorLabel,
      spaceId: 'family:shared',
      action: 'kiosk:chore:toggle',
      outcome: 'allowed',
      riskTier: 1,
      reason: `${nextCompleted ? 'Completed' : 'Reopened'} shared chore "${row.title}".`,
      metadata: {
        choreId,
        completed: nextCompleted,
        viaKiosk: actor.role === 'kiosk',
      },
    });

    const updated = this.mapChoreRow(
      this.db.get<ChoreRow>('SELECT * FROM chores WHERE id = ?', [choreId])!
    );
    this.eventSink?.emitSpaceEvent({
      type: 'chore.updated',
      spaceId: 'family:shared',
      payload: { action: 'toggled', chore: updated },
    });
    return updated;
  }

  /**
   * Builds the Kitchen Kiosk ambient dashboard strictly from `family:shared` data.
   * Never queries or caches `family:parents`, `kids:study`, or `member:<id>:private`.
   */
  async getDashboard(
    requester: FamilyMember,
    options?: { elevationToken?: string; now?: Date }
  ): Promise<KioskDashboard> {
    const currentNow = this.now(options?.now);
    const elevation = options?.elevationToken
      ? this.resolveElevation(options.elevationToken, { now: currentNow }).elevation
      : null;

    // 1. Chores (family:shared only)
    const choreRows = this.db.all<ChoreRow>(
      "SELECT * FROM chores WHERE space_id = 'family:shared' ORDER BY completed ASC, created_at ASC"
    );
    const chores = choreRows.map((r) => this.mapChoreRow(r));

    // 2. Open Needs You count (strictly family:shared ONLY!)
    const needsYouRow = this.db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM items WHERE space_id = 'family:shared' AND status = 'needs_you'"
    );
    const openNeedsYouCount = Number(needsYouRow?.cnt ?? 0);

    // 3. Shared items & memories (strictly WHERE space_id = 'family:shared')
    const sharedItems = this.db.all<{
      id: string;
      title: string;
      summary: string;
      status: string;
      created_at: string;
    }>(
      "SELECT id, title, summary, status, created_at FROM items WHERE space_id = 'family:shared' AND status != 'canceled' ORDER BY updated_at DESC LIMIT 20"
    );

    const sharedMemories = this.db.all<{
      id: string;
      title: string;
      content: string;
      tags_json: string;
      updated_at: string;
    }>(
      "SELECT id, title, content, tags_json, updated_at FROM memory_entries WHERE space_id = 'family:shared' ORDER BY updated_at DESC LIMIT 30"
    );

    // 4. Today's schedule (family calendar events only + shared items)
    const todaySchedule: KioskDashboard['todaySchedule'] = [];
    const schedulerBot = this.botLoader?.getManifestMap().get('scheduler');
    if (this.connectorGateway && schedulerBot) {
      const kioskMember = this.repository.getMember('kiosk') ?? requester;
      const calRes = await this.connectorGateway.invokeConnectorTool(
        {
          member: { ...kioskMember, role: 'kiosk', allowedSpaces: ['family:shared'] },
          bot: schedulerBot,
          activeSpace: 'family:shared',
        },
        'calendar',
        'list_events',
        {},
        { emitEvents: false }
      );
      if (calRes.outcome === 'allowed' && calRes.data && typeof calRes.data === 'object') {
        const events = (calRes.data as { events?: Array<Record<string, unknown>> }).events ?? [];
        for (const evt of events) {
          // Only include family events (attenuated work busy blocks have no title)
          if (evt.calendar === 'family' && typeof evt.title === 'string') {
            const startStr = typeof evt.start === 'string' ? evt.start : '';
            const timeLabel = startStr
              ? new Date(startStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              : 'Today';
            todaySchedule.push({
              id: String(evt.id ?? `cal_${todaySchedule.length}`),
              title: evt.title,
              timeLabel,
              source: 'calendar',
            });
          }
        }
      }
    }

    for (const item of sharedItems) {
      if (item.status === 'in_progress') {
        todaySchedule.push({
          id: item.id,
          title: item.title,
          timeLabel: 'Shared Task',
          source: 'item',
        });
      }
    }

    // 5. Dinner plan (from family:shared memory tagged dinner/meals)
    const dinnerMemory = sharedMemories.find((m) => {
      const tags = JSON.parse(m.tags_json) as string[];
      return tags.includes('dinner') || tags.includes('meals') || /dinner/i.test(m.title);
    });
    const dinnerPlan = dinnerMemory
      ? {
          title: dinnerMemory.title.replace(/^Tonight Dinner Plan:\s*/i, ''),
          details: dinnerMemory.content,
          updatedAt: dinnerMemory.updated_at,
        }
      : {
          title: 'Ask Home Chef to plan tonight’s dinner',
          details: 'No shared dinner plan recorded in family:shared yet.',
          updatedAt: null,
        };

    // 6. Grocery list (single source of truth: live Shared Grocery List artifact in family:shared)
    const groceryList: Array<{ id: string; text: string }> = [];
    const groceryArtifact = this.db.get<{
      id: string;
      title: string;
      content_json: string;
      updated_at: string;
    }>(
      "SELECT id, title, content_json, updated_at FROM artifacts WHERE space_id = 'family:shared' AND kind = 'grocery_list' ORDER BY updated_at DESC LIMIT 1"
    );
    if (groceryArtifact) {
      const content = JSON.parse(groceryArtifact.content_json) as ArtifactContent;
      for (const item of content.items ?? []) {
        if (!item.checked) {
          groceryList.push({
            id: item.id,
            text: item.quantity ? `${item.text} (${item.quantity})` : item.text,
          });
        }
      }
    } else {
      const groceryMemory = sharedMemories.find((m) => {
        const tags = JSON.parse(m.tags_json) as string[];
        return tags.includes('groceries') || /grocery/i.test(m.title);
      });
      if (groceryMemory) {
        const lines = groceryMemory.content
          .split(/\r?\n/)
          .map((l) => l.replace(/^[-*•]\s*/, '').trim())
          .filter(Boolean);
        lines.forEach((line, idx) => {
          groceryList.push({ id: `${groceryMemory.id}_${idx}`, text: line });
        });
      }
    }

    // 7. Child/teen avatar cards with chore progress counts
    const childAvatars = this.repository
      .listMembers()
      .filter((m) => m.role === 'child' || m.role === 'teen')
      .map((m) => {
        const assigned = chores.filter((c) => c.assignedMemberId === m.id);
        return {
          id: m.id,
          displayName: m.displayName,
          avatarColor: m.avatarColor,
          role: m.role,
          pendingChores: assigned.filter((c) => !c.completed).length,
          completedChores: assigned.filter((c) => c.completed).length,
        };
      });

    return {
      clearance: ['family:shared'],
      generatedAt: currentNow.toISOString(),
      todaySchedule: todaySchedule.slice(0, 8),
      dinnerPlan,
      chores,
      groceryList,
      openNeedsYouCount,
      childAvatars,
      elevation,
    };
  }

  /**
   * Time-limited parent PIN elevation from a Kitchen Kiosk session (default 5 min).
   */
  elevateWithParentPin(
    parentMemberId: string,
    pin: string,
    options?: { durationMs?: number; now?: Date }
  ): { token: string; elevation: KioskElevationStatus } {
    const parent = this.repository.getMember(parentMemberId);
    if (!parent) {
      throw new NotFoundError(`Member "${parentMemberId}" not found.`);
    }
    if (parent.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: parentMemberId,
        spaceId: 'family:shared',
        action: 'kiosk:elevation:start',
        outcome: 'denied',
        riskTier: 2,
        reason: `Non-parent "${parentMemberId}" (${parent.role}) cannot elevate a kiosk session.`,
      });
      throw new AccessDeniedError('Only parents may elevate a kiosk session.', {
        actorMemberId: parentMemberId,
        spaceId: 'family:shared',
      });
    }

    const durationMs = Math.max(50, Math.min(900_000, options?.durationMs ?? DEFAULT_ELEVATION_MS));
    const currentNow = this.now(options?.now);
    const unlocked = this.pinAuthManager.unlockProfile(parentMemberId, pin, {
      kind: 'kiosk_elevation',
      idleTimeoutMs: durationMs,
      sessionDurationMs: durationMs,
      now: currentNow,
    });

    const expiresMs = Date.parse(unlocked.session.expiresAt ?? currentNow.toISOString());
    const remainingMs = Math.max(0, expiresMs - currentNow.getTime());

    return {
      token: unlocked.token,
      elevation: {
        active: true,
        sessionId: unlocked.session.sessionId,
        parentMemberId: parent.id,
        parentDisplayName: parent.displayName,
        elevatedAt: unlocked.session.unlockedAt,
        expiresAt: unlocked.session.expiresAt,
        remainingMs,
        clearance: unlocked.session.effectiveClearance,
      },
    };
  }

  resolveElevation(
    token: string,
    options?: { now?: Date }
  ): {
    active: boolean;
    parent?: FamilyMember;
    isPinFresh: boolean;
    elevation: KioskElevationStatus;
  } {
    const currentNow = this.now(options?.now);
    const resolved = this.pinAuthManager.resolveSession(token, {
      expectedKind: 'kiosk_elevation',
      touch: false,
      now: currentNow,
    });

    if (!resolved.active || !resolved.member) {
      return {
        active: false,
        isPinFresh: false,
        elevation: {
          active: false,
          sessionId: null,
          parentMemberId: null,
          parentDisplayName: null,
          elevatedAt: null,
          expiresAt: null,
          remainingMs: 0,
          clearance: ['family:shared'],
          reason: resolved.session.reason,
        },
      };
    }

    const expiresMs = resolved.session.expiresAt
      ? Date.parse(resolved.session.expiresAt)
      : currentNow.getTime();

    return {
      active: true,
      parent: resolved.member,
      isPinFresh: resolved.isPinFresh,
      elevation: {
        active: true,
        sessionId: resolved.session.sessionId,
        parentMemberId: resolved.member.id,
        parentDisplayName: resolved.member.displayName,
        elevatedAt: resolved.session.unlockedAt,
        expiresAt: resolved.session.expiresAt,
        remainingMs: Math.max(0, expiresMs - currentNow.getTime()),
        clearance: resolved.session.effectiveClearance,
      },
    };
  }

  endElevation(token: string, options?: { now?: Date }): boolean {
    return this.pinAuthManager.lockSession(token, {
      now: options?.now,
      auditAction: 'kiosk:elevation:ended',
    });
  }

  private mapChoreRow(row: ChoreRow): Chore {
    return {
      id: row.id,
      spaceId: row.space_id,
      title: row.title,
      assignedMemberId: row.assigned_member_id,
      completed: row.completed === 1,
      completedAt: row.completed_at,
      completedByMemberId: row.completed_by_member_id,
      dueDate: row.due_date,
      points: Number(row.points),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
