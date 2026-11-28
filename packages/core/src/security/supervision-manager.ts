import {
  ChildLimitsSchema,
  ChildLimitsUpdateInputSchema,
  isTutorHintModeRequired,
  isWithinQuietHours,
  type ChildLimits,
  type ChildLimitsUpdateInput,
  type FamilyMember,
  type SpaceId,
  type StudentStudySummary,
  type StudySessionSummary,
  type WeeklyStudySummary,
} from '@family-os/shared';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';

export class SupervisionLimitError extends AccessDeniedError {
  public readonly limitKind: 'allowed_bots' | 'quiet_hours' | 'daily_cap';

  constructor(
    message: string,
    details: {
      actorMemberId: string;
      botId?: string;
      spaceId?: SpaceId;
      limitKind: 'allowed_bots' | 'quiet_hours' | 'daily_cap';
    }
  ) {
    super(message, details);
    this.name = 'SupervisionLimitError';
    this.limitKind = details.limitKind;
  }
}

interface ChildLimitsRow {
  member_id: string;
  allowed_bots_json: string | null;
  quiet_hours_enabled: number;
  quiet_hours_start: string;
  quiet_hours_end: string;
  daily_message_cap: number | null;
  tutor_hint_mode: number;
  updated_by_member_id: string;
  updated_at: string;
}

interface StudyMessageRow {
  id: string;
  space_id: SpaceId;
  bot_id: string;
  sender_type: 'member' | 'bot' | 'system';
  sender_id: string;
  content: string;
  created_at: string;
}

const TOPIC_KEYWORDS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Fractions', regex: /\bfraction/i },
  { label: 'Multiplication', regex: /\b(multiply|multiplication|times table|8x|7x|\d+\s*[×*x]\s*\d+)\b/i },
  { label: 'Algebra', regex: /\b(algebra|quadratic|equation|variable|solve for)\b/i },
  { label: 'Math', regex: /\b(math|arithmetic|geometry|sum|divide|subtract)\b/i },
  { label: 'Reading & Writing', regex: /\b(essay|reading|book report|paragraph|grammar|vocab)\b/i },
  { label: 'Biology', regex: /\b(biology|cell|respiration|photosynthesis|dna)\b/i },
  { label: 'Science', regex: /\b(science|physics|chemistry|experiment|planet)\b/i },
  { label: 'Coding & Robotics', regex: /\b(python|code|coding|robotics|loop|function)\b/i },
  { label: 'History', regex: /\b(history|civilization|revolution|constitution)\b/i },
];

function extractTopics(texts: string[]): string[] {
  const found = new Set<string>();
  const joined = texts.join('\n');
  for (const entry of TOPIC_KEYWORDS) {
    if (entry.regex.test(joined)) {
      found.add(entry.label);
    }
  }
  return Array.from(found);
}

/**
 * Enforces parent-configured per-child/teen limits (allowed bots, quiet hours,
 * daily message cap, Tutor hint mode) and builds Parents-only weekly study summaries.
 */
export class SupervisionManager {
  private readonly clock: () => Date;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    options?: { clock?: () => Date }
  ) {
    this.clock = options?.clock ?? (() => new Date());
  }

  private now(override?: Date): Date {
    return override ?? this.clock();
  }

  getLimits(memberId: string): ChildLimits {
    const row = this.db.get<ChildLimitsRow>(
      'SELECT * FROM child_limits WHERE member_id = ?',
      [memberId]
    );
    if (!row) {
      return ChildLimitsSchema.parse({
        memberId,
        allowedBots: null,
        quietHours: { enabled: false, startTime: '21:00', endTime: '07:00' },
        dailyMessageCap: null,
        tutorHintMode: true,
        updatedByMemberId: null,
        updatedAt: null,
      });
    }
    return this.mapRow(row);
  }

  listLimits(requester: FamilyMember): ChildLimits[] {
    if (requester.role !== 'parent') {
      throw new AccessDeniedError('Viewing child supervision limits is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }
    return this.repository
      .listMembers()
      .filter((m) => m.role === 'child' || m.role === 'teen')
      .map((m) => this.getLimits(m.id));
  }

  updateLimits(
    actor: FamilyMember,
    targetMemberId: string,
    rawPatch: ChildLimitsUpdateInput
  ): ChildLimits {
    if (actor.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: actor.id,
        action: 'supervision:limits:update',
        outcome: 'denied',
        riskTier: 2,
        reason: `Non-parent "${actor.id}" (${actor.role}) attempted to update limits for "${targetMemberId}".`,
      });
      throw new AccessDeniedError('Only parents may configure child supervision limits.', {
        actorMemberId: actor.id,
      });
    }

    const target = this.repository.getMember(targetMemberId);
    if (!target) {
      throw new NotFoundError(`Member "${targetMemberId}" not found.`);
    }

    const patch = ChildLimitsUpdateInputSchema.parse(rawPatch);
    const current = this.getLimits(targetMemberId);
    const merged: ChildLimits = {
      memberId: targetMemberId,
      allowedBots: patch.allowedBots !== undefined ? patch.allowedBots : current.allowedBots,
      quietHours: patch.quietHours ?? current.quietHours,
      dailyMessageCap:
        patch.dailyMessageCap !== undefined ? patch.dailyMessageCap : current.dailyMessageCap,
      tutorHintMode:
        patch.tutorHintMode !== undefined ? patch.tutorHintMode : current.tutorHintMode,
      updatedByMemberId: actor.id,
      updatedAt: this.now().toISOString(),
    };

    this.db.run(
      `INSERT INTO child_limits (
        member_id, allowed_bots_json, quiet_hours_enabled, quiet_hours_start,
        quiet_hours_end, daily_message_cap, tutor_hint_mode,
        updated_by_member_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(member_id) DO UPDATE SET
        allowed_bots_json = excluded.allowed_bots_json,
        quiet_hours_enabled = excluded.quiet_hours_enabled,
        quiet_hours_start = excluded.quiet_hours_start,
        quiet_hours_end = excluded.quiet_hours_end,
        daily_message_cap = excluded.daily_message_cap,
        tutor_hint_mode = excluded.tutor_hint_mode,
        updated_by_member_id = excluded.updated_by_member_id,
        updated_at = excluded.updated_at`,
      [
        merged.memberId,
        merged.allowedBots ? JSON.stringify(merged.allowedBots) : null,
        merged.quietHours.enabled ? 1 : 0,
        merged.quietHours.startTime,
        merged.quietHours.endTime,
        merged.dailyMessageCap,
        merged.tutorHintMode ? 1 : 0,
        actor.id,
        merged.updatedAt!,
      ]
    );

    this.repository.recordAudit({
      actorMemberId: actor.id,
      action: 'supervision:limits:update',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Updated supervision limits for "${targetMemberId}".`,
      metadata: {
        targetMemberId,
        allowedBots: merged.allowedBots,
        quietHours: merged.quietHours,
        dailyMessageCap: merged.dailyMessageCap,
        tutorHintMode: merged.tutorHintMode,
      },
    });

    return this.getLimits(targetMemberId);
  }

  isTutorHintModeActive(member: FamilyMember): boolean {
    const limits = this.getLimits(member.id);
    return isTutorHintModeRequired(member.role, limits.tutorHintMode);
  }

  countMessagesToday(memberId: string, nowOverride?: Date): number {
    const current = this.now(nowOverride);
    const dayStart = new Date(
      current.getFullYear(),
      current.getMonth(),
      current.getDate(),
      0,
      0,
      0,
      0
    ).toISOString();
    const dayEnd = new Date(
      current.getFullYear(),
      current.getMonth(),
      current.getDate() + 1,
      0,
      0,
      0,
      0
    ).toISOString();

    const row = this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
       FROM messages
       WHERE sender_type = 'member'
         AND sender_id = ?
         AND created_at >= ?
         AND created_at < ?`,
      [memberId, dayStart, dayEnd]
    );
    return Number(row?.cnt ?? 0);
  }

  getMemberLimitStatus(
    member: FamilyMember,
    nowOverride?: Date
  ): {
    limits: ChildLimits;
    messagesUsedToday: number;
    remainingMessages: number | null;
    inQuietHours: boolean;
  } {
    const current = this.now(nowOverride);
    const limits = this.getLimits(member.id);
    const messagesUsedToday = this.countMessagesToday(member.id, current);
    const remainingMessages =
      limits.dailyMessageCap === null
        ? null
        : Math.max(0, limits.dailyMessageCap - messagesUsedToday);
    const inQuietHours =
      (member.role === 'child' || member.role === 'teen') &&
      isWithinQuietHours(limits.quietHours, current);

    return {
      limits,
      messagesUsedToday,
      remainingMessages,
      inQuietHours,
    };
  }

  /**
   * Server-side enforcement executed inside `BotRunner.runChat` for supervised profiles.
   */
  enforceChatLimits(member: FamilyMember, botId: string, nowOverride?: Date): void {
    if (member.role !== 'child' && member.role !== 'teen') {
      return;
    }

    const current = this.now(nowOverride);
    const limits = this.getLimits(member.id);

    if (limits.allowedBots !== null && !limits.allowedBots.includes(botId)) {
      const reason = `Bot "${botId}" is not in ${member.displayName}'s allowed bot list.`;
      this.repository.recordAudit({
        actorMemberId: member.id,
        botId,
        action: 'supervision:bot_blocked',
        outcome: 'denied',
        riskTier: 1,
        reason,
      });
      throw new SupervisionLimitError(reason, {
        actorMemberId: member.id,
        botId,
        limitKind: 'allowed_bots',
      });
    }

    if (isWithinQuietHours(limits.quietHours, current)) {
      const reason = `Quiet hours are active (${limits.quietHours.startTime}–${limits.quietHours.endTime}). Bots rest until ${limits.quietHours.endTime}.`;
      this.repository.recordAudit({
        actorMemberId: member.id,
        botId,
        action: 'supervision:quiet_hours',
        outcome: 'denied',
        riskTier: 1,
        reason,
        metadata: { quietHours: limits.quietHours },
      });
      throw new SupervisionLimitError(reason, {
        actorMemberId: member.id,
        botId,
        limitKind: 'quiet_hours',
      });
    }

    if (limits.dailyMessageCap !== null) {
      const usedToday = this.countMessagesToday(member.id, current);
      if (usedToday >= limits.dailyMessageCap) {
        const reason = `Daily message limit reached (${usedToday}/${limits.dailyMessageCap}) for ${member.displayName}.`;
        this.repository.recordAudit({
          actorMemberId: member.id,
          botId,
          action: 'supervision:daily_cap',
          outcome: 'denied',
          riskTier: 1,
          reason,
          metadata: { usedToday, dailyMessageCap: limits.dailyMessageCap },
        });
        throw new SupervisionLimitError(reason, {
          actorMemberId: member.id,
          botId,
          limitKind: 'daily_cap',
        });
      }
    }
  }

  /**
   * Parents-only weekly study summary built strictly from `kids:study` and `family:shared`
   * Study Tutor messages, `kids:study` items/memories, and hint filter logs.
   */
  getWeeklyStudySummary(
    requester: FamilyMember,
    options?: { memberId?: string; days?: number; now?: Date }
  ): WeeklyStudySummary {
    if (requester.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: requester.id,
        action: 'study:summary',
        outcome: 'denied',
        riskTier: 2,
        reason: `Non-parent "${requester.id}" (${requester.role}) attempted to read weekly study summary.`,
      });
      throw new AccessDeniedError('Weekly study summary is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }

    const current = this.now(options?.now);
    const windowDays = Math.max(1, Math.min(30, options?.days ?? 7));
    const toIso = current.toISOString();
    const fromIso = new Date(current.getTime() - windowDays * 86_400_000).toISOString();

    const students = this.repository
      .listMembers()
      .filter((m) => (m.role === 'child' || m.role === 'teen') && (!options?.memberId || m.id === options.memberId));

    const summaries: StudentStudySummary[] = [];
    let totalSessions = 0;
    let totalMinutes = 0;

    for (const student of students) {
      // Strictly space-scoped study data ONLY (`kids:study`, `family:shared`) — never private or parents spaces
      const msgRows = this.db.all<StudyMessageRow>(
        `SELECT * FROM messages
         WHERE bot_id = 'tutor'
           AND space_id IN ('kids:study', 'family:shared')
           AND sender_type = 'member'
           AND sender_id = ?
           AND created_at >= ?
           AND created_at <= ?
         ORDER BY created_at ASC`,
        [student.id, fromIso, toIso]
      );

      const memRows = this.db.all<{ title: string; content: string; tags_json: string }>(
        `SELECT title, content, tags_json FROM memory_entries
         WHERE space_id = 'kids:study' AND created_by_member_id = ?`,
        [student.id]
      );

      const itemRows = this.db.all<{ title: string; summary: string }>(
        `SELECT title, summary FROM items
         WHERE space_id = 'kids:study' AND created_by_member_id = ?`,
        [student.id]
      );

      const interventionRow = this.db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM audit_log
         WHERE actor_member_id = ?
           AND action = 'tutor:answer_filtered'
           AND timestamp >= ?
           AND timestamp <= ?`,
        [student.id, fromIso, toIso]
      );

      // Cluster messages into study sessions separated by > 30 minutes of inactivity
      const sessions: StudySessionSummary[] = [];
      let currentGroup: StudyMessageRow[] = [];

      const flushGroup = () => {
        if (currentGroup.length === 0) return;
        const first = currentGroup[0]!;
        const last = currentGroup[currentGroup.length - 1]!;
        const spanMin = Math.round(
          (Date.parse(last.created_at) - Date.parse(first.created_at)) / 60_000
        );
        const durationMinutes = Math.max(currentGroup.length * 2, spanMin + 2);
        sessions.push({
          startedAt: first.created_at,
          endedAt: last.created_at,
          durationMinutes,
          messageCount: currentGroup.length,
          topics: extractTopics(currentGroup.map((m) => m.content)),
        });
        currentGroup = [];
      };

      for (const msg of msgRows) {
        const prev = currentGroup[currentGroup.length - 1];
        if (prev && Date.parse(msg.created_at) - Date.parse(prev.created_at) > 30 * 60_000) {
          flushGroup();
        }
        currentGroup.push(msg);
      }
      flushGroup();

      const studentMinutes = sessions.reduce((acc, s) => acc + s.durationMinutes, 0);
      const extraTexts = [
        ...msgRows.map((m) => m.content),
        ...memRows.flatMap((m) => [m.title, m.content, ...(JSON.parse(m.tags_json) as string[])]),
        ...itemRows.flatMap((i) => [i.title, i.summary]),
      ];
      const topics = extractTopics(extraTexts);

      totalSessions += sessions.length;
      totalMinutes += studentMinutes;

      summaries.push({
        memberId: student.id,
        displayName: student.displayName,
        role: student.role,
        sessionCount: sessions.length,
        totalMinutes: studentMinutes,
        messageCount: msgRows.length,
        topics,
        hintInterventions: Number(interventionRow?.cnt ?? 0),
        sessions,
      });
    }

    return {
      windowDays,
      fromIso,
      toIso,
      totalSessions,
      totalMinutes,
      students: summaries,
    };
  }

  private mapRow(row: ChildLimitsRow): ChildLimits {
    return {
      memberId: row.member_id,
      allowedBots: row.allowed_bots_json ? (JSON.parse(row.allowed_bots_json) as string[]) : null,
      quietHours: {
        enabled: row.quiet_hours_enabled === 1,
        startTime: row.quiet_hours_start,
        endTime: row.quiet_hours_end,
      },
      dailyMessageCap: row.daily_message_cap !== null ? Number(row.daily_message_cap) : null,
      tutorHintMode: row.tutor_hint_mode === 1,
      updatedByMemberId: row.updated_by_member_id,
      updatedAt: row.updated_at,
    };
  }
}
