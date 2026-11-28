import crypto from 'node:crypto';
import {
  HostSecuritySettingsSchema,
  PinSchema,
  resolveMemberPermittedSpaces,
  type FamilyMember,
  type HostSecuritySettings,
  type HostSessionStatus,
  type MemberPinStatus,
  type SpaceId,
} from '@family-os/shared';
import type { SqliteAdapter } from '../db/sqlite.js';
import { UnauthorizedError } from '../pairing/pairing-manager.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SecretStore } from '../secrets/secret-store.js';

export class PinLockedError extends Error {
  public readonly statusCode = 429;
  public readonly lockedUntil: string;
  public readonly retryAfterMs: number;

  constructor(message: string, details: { lockedUntil: string; retryAfterMs: number }) {
    super(message);
    this.name = 'PinLockedError';
    this.lockedUntil = details.lockedUntil;
    this.retryAfterMs = details.retryAfterMs;
  }
}

export class PinRequiredError extends Error {
  public readonly statusCode = 401;

  constructor(message = 'PIN unlock is required.') {
    super(message);
    this.name = 'PinRequiredError';
  }
}

interface MemberPinRow {
  member_id: string;
  pin_hash: string;
  pin_salt: string;
  scrypt_n: number;
  scrypt_r: number;
  scrypt_p: number;
  failed_attempts: number;
  locked_until: string | null;
  lockout_count: number;
  last_verified_at: string | null;
  updated_by_member_id: string;
  updated_at: string;
}

interface HostSessionRow {
  id: string;
  member_id: string;
  token_hash: string;
  idle_timeout_ms: number;
  unlocked_at: string;
  last_activity_at: string;
  expires_at: string;
  pin_verified_at: string;
  revoked_at: string | null;
  kind: 'host' | 'kiosk_elevation';
}

export interface ScryptPinDigest {
  hashHex: string;
  saltHex: string;
  N: number;
  r: number;
  p: number;
}

export interface ResolvedHostSession {
  active: boolean;
  locked: boolean;
  member?: FamilyMember;
  isPinFresh: boolean;
  session: HostSessionStatus;
}

const DEFAULT_SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keyLen: 64 } as const;
const SECURITY_SETTINGS_KEY = 'host_security_settings';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Hashes a 4-8 digit PIN using salted `crypto.scryptSync`.
 */
export function hashPinScrypt(pin: string): ScryptPinDigest {
  const validPin = PinSchema.parse(pin);
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(validPin, salt, DEFAULT_SCRYPT_PARAMS.keyLen, {
    N: DEFAULT_SCRYPT_PARAMS.N,
    r: DEFAULT_SCRYPT_PARAMS.r,
    p: DEFAULT_SCRYPT_PARAMS.p,
  });
  return {
    hashHex: derived.toString('hex'),
    saltHex: salt.toString('hex'),
    N: DEFAULT_SCRYPT_PARAMS.N,
    r: DEFAULT_SCRYPT_PARAMS.r,
    p: DEFAULT_SCRYPT_PARAMS.p,
  };
}

/**
 * Verifies a PIN against a stored scrypt hash + salt using constant-time comparison.
 */
export function verifyPinScrypt(
  pin: string,
  hashHex: string,
  saltHex: string,
  params: { N: number; r: number; p: number }
): boolean {
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const derived = crypto.scryptSync(pin, salt, expected.byteLength, {
    N: params.N,
    r: params.r,
    p: params.p,
  });
  if (derived.byteLength !== expected.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Manages per-member salted scrypt PINs, rate-limited lockout backoff,
 * short-lived host sessions with idle auto-lock back to `family:shared`,
 * and fresh PIN confirmation windows for Tier 3 critical actions.
 */
export class PinAuthManager {
  private readonly clock: () => Date;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly secretStore: SecretStore,
    options?: { clock?: () => Date }
  ) {
    this.clock = options?.clock ?? (() => new Date());
  }

  private now(override?: Date): Date {
    return override ?? this.clock();
  }

  getSecuritySettings(): HostSecuritySettings {
    const raw = this.repository.getHubSetting<unknown>(SECURITY_SETTINGS_KEY, {});
    const parsed = HostSecuritySettingsSchema.safeParse(raw);
    return parsed.success ? parsed.data : HostSecuritySettingsSchema.parse({});
  }

  updateSecuritySettings(
    actor: FamilyMember,
    patch: Partial<HostSecuritySettings>
  ): HostSecuritySettings {
    if (actor.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: actor.id,
        action: 'security:settings:update',
        outcome: 'denied',
        riskTier: 2,
        reason: `Non-parent "${actor.id}" (${actor.role}) attempted to update host security settings.`,
      });
      throw new AccessDeniedError('Only parents may update host security settings.', {
        actorMemberId: actor.id,
      });
    }

    const current = this.getSecuritySettings();
    const next = HostSecuritySettingsSchema.parse({ ...current, ...patch });
    this.repository.setHubSetting(SECURITY_SETTINGS_KEY, next);

    this.repository.recordAudit({
      actorMemberId: actor.id,
      action: 'security:settings:update',
      outcome: 'allowed',
      riskTier: 2,
      reason: 'Updated host profile security & idle auto-lock settings.',
      metadata: {
        idleTimeoutMs: next.idleTimeoutMs,
        tier3FreshPinWindowMs: next.tier3FreshPinWindowMs,
        maxFailedAttempts: next.maxFailedAttempts,
        lockoutBaseMs: next.lockoutBaseMs,
      },
    });

    return next;
  }

  hasPin(memberId: string): boolean {
    const row = this.db.get<{ member_id: string }>(
      'SELECT member_id FROM member_pins WHERE member_id = ?',
      [memberId]
    );
    return Boolean(row);
  }

  getPinStatus(memberId: string): MemberPinStatus {
    const member = this.repository.getMember(memberId);
    if (!member) {
      throw new NotFoundError(`Member "${memberId}" not found.`);
    }
    const row = this.db.get<MemberPinRow>(
      'SELECT * FROM member_pins WHERE member_id = ?',
      [memberId]
    );
    const nowMs = this.now().getTime();
    const activeLock =
      row?.locked_until && Date.parse(row.locked_until) > nowMs ? row.locked_until : null;

    return {
      memberId,
      hasPin: Boolean(row),
      requiresPin: member.requiresPin || Boolean(row),
      failedAttempts: row?.failed_attempts ?? 0,
      lockedUntil: activeLock,
      updatedAt: row?.updated_at ?? null,
    };
  }

  listPinStatuses(requester: FamilyMember): MemberPinStatus[] {
    if (requester.role !== 'parent') {
      throw new AccessDeniedError('Viewing household PIN statuses is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }
    return this.repository.listMembers().map((m) => this.getPinStatus(m.id));
  }

  /**
   * Sets or resets a member's 4-8 digit PIN.
   * - Parents may set or reset any non-kiosk member's PIN.
   * - Non-parent members may only change their own PIN (requiring `currentPin` if already set).
   * - Kiosk profiles cannot set or own personal PINs.
   */
  setPin(
    actor: FamilyMember,
    targetMemberId: string,
    newPin: string,
    options?: { currentPin?: string; now?: Date }
  ): MemberPinStatus {
    if (actor.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk sessions cannot set or modify member PINs.', {
        actorMemberId: actor.id,
      });
    }

    const target = this.repository.getMember(targetMemberId);
    if (!target) {
      throw new NotFoundError(`Member "${targetMemberId}" not found.`);
    }
    if (target.role === 'kiosk') {
      throw new AccessDeniedError('Kiosk profile cannot have a personal PIN.', {
        actorMemberId: actor.id,
      });
    }

    const isParent = actor.role === 'parent';
    const isSelf = actor.id === targetMemberId;

    if (!isParent && !isSelf) {
      this.repository.recordAudit({
        actorMemberId: actor.id,
        action: 'security:pin:set',
        outcome: 'denied',
        riskTier: 2,
        reason: `Member "${actor.id}" (${actor.role}) attempted to set PIN for "${targetMemberId}".`,
        metadata: { targetMemberId },
      });
      throw new AccessDeniedError('Only parents may set or reset another member PIN.', {
        actorMemberId: actor.id,
      });
    }

    if (!isParent && this.hasPin(targetMemberId)) {
      if (!options?.currentPin) {
        throw new PinRequiredError('Current PIN is required to change your PIN.');
      }
      this.verifyPin(targetMemberId, options.currentPin, { now: options?.now });
    }

    const validPin = PinSchema.parse(newPin);
    const digest = hashPinScrypt(validPin);
    const nowIso = this.now(options?.now).toISOString();

    this.db.run(
      `INSERT INTO member_pins (
        member_id, pin_hash, pin_salt, scrypt_n, scrypt_r, scrypt_p,
        failed_attempts, locked_until, lockout_count, last_verified_at,
        updated_by_member_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?, ?)
      ON CONFLICT(member_id) DO UPDATE SET
        pin_hash = excluded.pin_hash,
        pin_salt = excluded.pin_salt,
        scrypt_n = excluded.scrypt_n,
        scrypt_r = excluded.scrypt_r,
        scrypt_p = excluded.scrypt_p,
        failed_attempts = 0,
        locked_until = NULL,
        lockout_count = 0,
        updated_by_member_id = excluded.updated_by_member_id,
        updated_at = excluded.updated_at`,
      [
        targetMemberId,
        digest.hashHex,
        digest.saltHex,
        digest.N,
        digest.r,
        digest.p,
        actor.id,
        nowIso,
      ]
    );

    this.db.run('UPDATE members SET requires_pin = 1 WHERE id = ?', [targetMemberId]);

    this.repository.recordAudit({
      actorMemberId: actor.id,
      action: 'security:pin:set',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Updated PIN hash for "${targetMemberId}".`,
      metadata: { targetMemberId, byParent: isParent },
    });

    return this.getPinStatus(targetMemberId);
  }

  /**
   * Verifies a member's PIN with rate limiting / exponential lockout backoff and audit logging.
   * Never records plaintext PINs anywhere.
   */
  verifyPin(
    memberId: string,
    pin: string,
    options?: { now?: Date }
  ): { verified: true; verifiedAt: string } {
    const row = this.db.get<MemberPinRow>(
      'SELECT * FROM member_pins WHERE member_id = ?',
      [memberId]
    );
    if (!row) {
      throw new UnauthorizedError(`No PIN is configured for member "${memberId}".`);
    }

    const currentNow = this.now(options?.now);
    const nowMs = currentNow.getTime();
    const nowIso = currentNow.toISOString();
    const settings = this.getSecuritySettings();

    if (row.locked_until) {
      const lockedUntilMs = Date.parse(row.locked_until);
      if (Number.isFinite(lockedUntilMs) && lockedUntilMs > nowMs) {
        const retryAfterMs = lockedUntilMs - nowMs;
        this.repository.recordAudit({
          actorMemberId: memberId,
          action: 'security:pin:verify',
          outcome: 'denied',
          riskTier: 2,
          reason: `PIN verification blocked for "${memberId}" during active lockout until ${row.locked_until}.`,
          metadata: {
            targetMemberId: memberId,
            failedAttempts: row.failed_attempts,
            lockedUntil: row.locked_until,
          },
        });
        throw new PinLockedError(
          `Too many failed PIN attempts. Try again after ${row.locked_until}.`,
          { lockedUntil: row.locked_until, retryAfterMs }
        );
      }
    }

    const formatOk = PinSchema.safeParse(pin).success;
    const matched =
      formatOk &&
      verifyPinScrypt(pin, row.pin_hash, row.pin_salt, {
        N: row.scrypt_n,
        r: row.scrypt_r,
        p: row.scrypt_p,
      });

    if (!matched) {
      const nextFailed = row.failed_attempts + 1;
      if (nextFailed >= settings.maxFailedAttempts) {
        const nextLockoutCount = row.lockout_count + 1;
        const backoffMs = settings.lockoutBaseMs * Math.min(16, 2 ** (nextLockoutCount - 1));
        const lockedUntil = new Date(nowMs + backoffMs).toISOString();

        this.db.run(
          `UPDATE member_pins
           SET failed_attempts = ?, locked_until = ?, lockout_count = ?
           WHERE member_id = ?`,
          [nextFailed, lockedUntil, nextLockoutCount, memberId]
        );

        this.repository.recordAudit({
          actorMemberId: memberId,
          action: 'security:pin:verify',
          outcome: 'denied',
          riskTier: 2,
          reason: `PIN verification failed (${nextFailed} attempts); account locked until ${lockedUntil}.`,
          metadata: {
            targetMemberId: memberId,
            failedAttempts: nextFailed,
            lockoutCount: nextLockoutCount,
            lockedUntil,
          },
        });

        throw new PinLockedError(
          `Too many failed PIN attempts (${nextFailed}). Locked until ${lockedUntil}.`,
          { lockedUntil, retryAfterMs: backoffMs }
        );
      }

      this.db.run('UPDATE member_pins SET failed_attempts = ? WHERE member_id = ?', [
        nextFailed,
        memberId,
      ]);

      this.repository.recordAudit({
        actorMemberId: memberId,
        action: 'security:pin:verify',
        outcome: 'denied',
        riskTier: 2,
        reason: `Invalid PIN attempt (${nextFailed}/${settings.maxFailedAttempts}) for "${memberId}".`,
        metadata: {
          targetMemberId: memberId,
          failedAttempts: nextFailed,
        },
      });

      throw new UnauthorizedError('Invalid PIN.');
    }

    this.db.run(
      `UPDATE member_pins
       SET failed_attempts = 0, locked_until = NULL, lockout_count = 0, last_verified_at = ?
       WHERE member_id = ?`,
      [nowIso, memberId]
    );

    this.repository.recordAudit({
      actorMemberId: memberId,
      action: 'security:pin:verify',
      outcome: 'allowed',
      riskTier: 1,
      reason: `PIN verified for "${memberId}".`,
      metadata: { targetMemberId: memberId },
    });

    return { verified: true, verifiedAt: nowIso };
  }

  /**
   * Unlocks a host profile (requiring PIN when configured) and issues a short-lived signed session token.
   */
  unlockProfile(
    targetMemberId: string,
    pin: string | undefined,
    options?: {
      now?: Date;
      idleTimeoutMs?: number;
      sessionDurationMs?: number;
      kind?: 'host' | 'kiosk_elevation';
    }
  ): { token: string; session: HostSessionStatus; member: FamilyMember } {
    const member = this.repository.getMember(targetMemberId);
    if (!member) {
      throw new NotFoundError(`Member "${targetMemberId}" not found.`);
    }

    const kind = options?.kind ?? 'host';
    const currentNow = this.now(options?.now);
    const nowMs = currentNow.getTime();
    const nowIso = currentNow.toISOString();
    const settings = this.getSecuritySettings();

    const pinRequired = kind === 'kiosk_elevation' || this.hasPin(targetMemberId);
    if (pinRequired) {
      if (!pin) {
        throw new PinRequiredError(`PIN is required to unlock "${member.displayName}".`);
      }
      this.verifyPin(targetMemberId, pin, { now: currentNow });
    }

    const idleTimeoutMs = options?.idleTimeoutMs ?? settings.idleTimeoutMs;
    const sessionDurationMs =
      options?.sessionDurationMs ??
      (kind === 'kiosk_elevation' ? idleTimeoutMs : Math.max(idleTimeoutMs * 6, 30 * 60_000));
    const expiresAt = new Date(nowMs + sessionDurationMs).toISOString();
    const freshPinExpiresAt = new Date(nowMs + settings.tier3FreshPinWindowMs).toISOString();

    const sessionId = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const token = this.mintSessionToken(sessionId, member.id);
    const tokenHash = sha256Hex(token);

    this.db.run(
      `INSERT INTO host_sessions (
        id, member_id, token_hash, idle_timeout_ms, unlocked_at,
        last_activity_at, expires_at, pin_verified_at, revoked_at, kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [
        sessionId,
        member.id,
        tokenHash,
        idleTimeoutMs,
        nowIso,
        nowIso,
        expiresAt,
        nowIso,
        kind,
      ]
    );

    this.repository.recordAudit({
      actorMemberId: member.id,
      action: kind === 'kiosk_elevation' ? 'kiosk:elevation:start' : 'security:session:unlock',
      outcome: 'allowed',
      riskTier: kind === 'kiosk_elevation' ? 2 : 1,
      spaceId: kind === 'kiosk_elevation' ? 'family:shared' : null,
      reason:
        kind === 'kiosk_elevation'
          ? `Elevated kitchen kiosk to parent "${member.id}" until ${expiresAt}.`
          : `Unlocked host session for "${member.id}" (${member.role}).`,
      metadata: { sessionId, idleTimeoutMs, expiresAt, kind },
    });

    const session: HostSessionStatus = {
      sessionId,
      memberId: member.id,
      role: member.role,
      locked: false,
      effectiveClearance: resolveMemberPermittedSpaces(member),
      unlockedAt: nowIso,
      lastActivityAt: nowIso,
      expiresAt,
      pinVerifiedAt: nowIso,
      freshPinExpiresAt,
      idleTimeoutMs,
      tier3FreshPinWindowMs: settings.tier3FreshPinWindowMs,
    };

    return { token, session, member };
  }

  /**
   * Resolves a host or kiosk-elevation session token, enforcing idle auto-lock & hard expiry.
   */
  resolveSession(
    token: string,
    options?: {
      now?: Date;
      touch?: boolean;
      expectedKind?: 'host' | 'kiosk_elevation';
    }
  ): ResolvedHostSession {
    const settings = this.getSecuritySettings();
    const fallbackLocked = (memberId = 'kiosk', reason = 'locked'): ResolvedHostSession => ({
      active: false,
      locked: true,
      isPinFresh: false,
      session: {
        sessionId: null,
        memberId,
        role: 'kiosk',
        locked: true,
        effectiveClearance: ['family:shared'],
        unlockedAt: null,
        lastActivityAt: null,
        expiresAt: null,
        pinVerifiedAt: null,
        freshPinExpiresAt: null,
        idleTimeoutMs: settings.idleTimeoutMs,
        tier3FreshPinWindowMs: settings.tier3FreshPinWindowMs,
        reason,
      },
    });

    const trimmed = token.trim();
    if (!this.verifySessionTokenFormat(trimmed)) {
      return fallbackLocked('kiosk', 'invalid_session');
    }

    const row = this.db.get<HostSessionRow>(
      'SELECT * FROM host_sessions WHERE token_hash = ?',
      [sha256Hex(trimmed)]
    );
    if (!row) {
      return fallbackLocked('kiosk', 'invalid_session');
    }

    if (options?.expectedKind && row.kind !== options.expectedKind) {
      return fallbackLocked('kiosk', 'invalid_session_kind');
    }

    if (row.revoked_at) {
      return fallbackLocked(row.member_id, 'session_locked');
    }

    const currentNow = this.now(options?.now);
    const nowMs = currentNow.getTime();
    const nowIso = currentNow.toISOString();
    const lastActivityMs = Date.parse(row.last_activity_at);
    const expiresMs = Date.parse(row.expires_at);

    const idleExceeded =
      Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > row.idle_timeout_ms;
    const hardExpired = Number.isFinite(expiresMs) && nowMs >= expiresMs;

    if (idleExceeded || hardExpired) {
      const reason = hardExpired ? 'session_expired' : 'idle_timeout';
      const changed = this.db.run(
        'UPDATE host_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        [nowIso, row.id]
      );
      if (Number(changed.changes) > 0) {
        this.repository.recordAudit({
          actorMemberId: row.member_id,
          action: row.kind === 'kiosk_elevation' ? 'kiosk:elevation:expired' : 'security:session:idle_lock',
          outcome: 'allowed',
          riskTier: 1,
          spaceId: 'family:shared',
          reason:
            row.kind === 'kiosk_elevation'
              ? `Kiosk parent elevation expired (${reason}); returned to family:shared.`
              : `Host session auto-locked back to family:shared (${reason}).`,
          metadata: { sessionId: row.id, reason },
        });
      }
      return fallbackLocked(row.member_id, reason);
    }

    const member = this.repository.getMember(row.member_id);
    if (!member) {
      return fallbackLocked('kiosk', 'member_not_found');
    }

    let lastActivityAt = row.last_activity_at;
    if (options?.touch !== false) {
      this.db.run('UPDATE host_sessions SET last_activity_at = ? WHERE id = ?', [
        nowIso,
        row.id,
      ]);
      lastActivityAt = nowIso;
    }

    const pinVerifiedMs = Date.parse(row.pin_verified_at);
    const isPinFresh =
      Number.isFinite(pinVerifiedMs) &&
      nowMs - pinVerifiedMs <= settings.tier3FreshPinWindowMs;
    const freshPinExpiresAt = Number.isFinite(pinVerifiedMs)
      ? new Date(pinVerifiedMs + settings.tier3FreshPinWindowMs).toISOString()
      : null;

    return {
      active: true,
      locked: false,
      member,
      isPinFresh,
      session: {
        sessionId: row.id,
        memberId: member.id,
        role: member.role,
        locked: false,
        effectiveClearance: resolveMemberPermittedSpaces(member),
        unlockedAt: row.unlocked_at,
        lastActivityAt,
        expiresAt: row.expires_at,
        pinVerifiedAt: row.pin_verified_at,
        freshPinExpiresAt,
        idleTimeoutMs: row.idle_timeout_ms,
        tier3FreshPinWindowMs: settings.tier3FreshPinWindowMs,
      },
    };
  }

  /**
   * Re-verifies PIN to refresh the Tier 3 step-up confirmation timestamp.
   */
  confirmStepUp(
    memberId: string,
    pin: string,
    options?: { sessionToken?: string; now?: Date }
  ): {
    verified: true;
    memberId: string;
    pinVerifiedAt: string;
    freshPinExpiresAt: string;
  } {
    const currentNow = this.now(options?.now);
    const { verifiedAt } = this.verifyPin(memberId, pin, { now: currentNow });
    const settings = this.getSecuritySettings();
    const freshPinExpiresAt = new Date(
      currentNow.getTime() + settings.tier3FreshPinWindowMs
    ).toISOString();

    if (options?.sessionToken) {
      const tokenHash = sha256Hex(options.sessionToken.trim());
      this.db.run(
        `UPDATE host_sessions
         SET pin_verified_at = ?, last_activity_at = ?
         WHERE token_hash = ? AND member_id = ? AND revoked_at IS NULL`,
        [verifiedAt, verifiedAt, tokenHash, memberId]
      );
    }

    this.repository.recordAudit({
      actorMemberId: memberId,
      action: 'security:pin:step_up',
      outcome: 'allowed',
      riskTier: 3,
      reason: `Fresh Tier 3 PIN confirmation recorded for "${memberId}".`,
      metadata: { freshPinExpiresAt },
    });

    return {
      verified: true,
      memberId,
      pinVerifiedAt: verifiedAt,
      freshPinExpiresAt,
    };
  }

  /**
   * Checks whether a member has a fresh PIN verification within the configured Tier 3 window.
   */
  isTier3PinFresh(
    memberId: string,
    options?: { sessionToken?: string; now?: Date }
  ): boolean {
    const currentNow = this.now(options?.now);
    const nowMs = currentNow.getTime();
    const settings = this.getSecuritySettings();

    if (options?.sessionToken) {
      const resolved = this.resolveSession(options.sessionToken, {
        now: currentNow,
        touch: false,
      });
      if (!resolved.active || resolved.member?.id !== memberId) {
        return false;
      }
      return resolved.isPinFresh;
    }

    const row = this.db.get<MemberPinRow>(
      'SELECT * FROM member_pins WHERE member_id = ?',
      [memberId]
    );
    if (!row || !row.last_verified_at) {
      return false;
    }
    const verifiedMs = Date.parse(row.last_verified_at);
    return Number.isFinite(verifiedMs) && nowMs - verifiedMs <= settings.tier3FreshPinWindowMs;
  }

  lockSession(
    token: string,
    options?: { now?: Date; auditAction?: string }
  ): boolean {
    const trimmed = token.trim();
    if (!trimmed) return false;
    const tokenHash = sha256Hex(trimmed);
    const row = this.db.get<HostSessionRow>(
      'SELECT * FROM host_sessions WHERE token_hash = ? AND revoked_at IS NULL',
      [tokenHash]
    );
    if (!row) return false;

    const nowIso = this.now(options?.now).toISOString();
    const res = this.db.run(
      'UPDATE host_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      [nowIso, row.id]
    );

    if (Number(res.changes) > 0) {
      this.repository.recordAudit({
        actorMemberId: row.member_id,
        action: options?.auditAction ?? 'security:session:lock',
        outcome: 'allowed',
        riskTier: 1,
        spaceId: 'family:shared',
        reason: `Session "${row.id}" locked back to family:shared clearance.`,
        metadata: { sessionId: row.id },
      });
      return true;
    }
    return false;
  }

  buildLockedStatus(memberId = 'kiosk', reason = 'pin_required'): HostSessionStatus {
    const settings = this.getSecuritySettings();
    const lockedClearance: SpaceId[] = ['family:shared'];
    return {
      sessionId: null,
      memberId,
      role: 'kiosk',
      locked: true,
      effectiveClearance: lockedClearance,
      unlockedAt: null,
      lastActivityAt: null,
      expiresAt: null,
      pinVerifiedAt: null,
      freshPinExpiresAt: null,
      idleTimeoutMs: settings.idleTimeoutMs,
      tier3FreshPinWindowMs: settings.tier3FreshPinWindowMs,
      reason,
    };
  }

  private mintSessionToken(sessionId: string, memberId: string): string {
    const nonce = crypto.randomBytes(20).toString('hex');
    const payload = `fos_sess.${sessionId}.${memberId}.${nonce}`;
    const sig = crypto
      .createHmac('sha256', this.secretStore.getSigningKey('host-session-signing'))
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  private verifySessionTokenFormat(token: string): boolean {
    const parts = token.split('.');
    if (parts.length !== 5 || parts[0] !== 'fos_sess') {
      return false;
    }
    const payload = parts.slice(0, 4).join('.');
    const providedSig = parts[4]!;
    const expectedSig = crypto
      .createHmac('sha256', this.secretStore.getSigningKey('host-session-signing'))
      .update(payload)
      .digest('hex');

    if (providedSig.length !== expectedSig.length) {
      return false;
    }
    return crypto.timingSafeEqual(
      Buffer.from(providedSig, 'utf8'),
      Buffer.from(expectedSig, 'utf8')
    );
  }
}
