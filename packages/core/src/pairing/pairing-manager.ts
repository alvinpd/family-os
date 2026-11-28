import crypto from 'node:crypto';
import os from 'node:os';
import type {
  FamilyMember,
  PairedDevice,
  PairingInviteRecord,
} from '@family-os/shared';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { generateQrSvg } from './qr-svg.js';

export class UnauthorizedError extends Error {
  public readonly statusCode = 401;

  constructor(message: string) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

interface PairingInviteRow {
  id: string;
  code_hash: string;
  code_hint: string;
  member_id: string;
  device_label: string;
  created_by_member_id: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

interface PairedDeviceRow {
  id: string;
  member_id: string;
  device_label: string;
  token_hash: string;
  created_by_member_id: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface CreatedPairingInvite {
  invite: PairingInviteRecord;
  code: string;
  pairingUrl: string;
  qrSvg: string;
}

export interface ClaimedDeviceSession {
  device: PairedDevice;
  member: FamilyMember;
  token: string;
}

const DEFAULT_INVITE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateFormattedCode(): string {
  const bytes = crypto.randomBytes(12);
  let chars = '';
  for (let i = 0; i < 12; i++) {
    chars += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/**
 * Detects the host's primary non-internal IPv4 LAN address (e.g. `192.168.1.42`).
 */
export function detectLanIpv4(): string | null {
  const interfaces = os.networkInterfaces();
  const candidates: string[] = [];

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const addr of entries) {
      if (addr.family === 'IPv4' && !addr.internal && addr.address) {
        // Prefer standard RFC1918 private LAN addresses first
        if (
          addr.address.startsWith('192.168.') ||
          addr.address.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address)
        ) {
          return addr.address;
        }
        candidates.push(addr.address);
      }
    }
  }

  return candidates[0] ?? null;
}

/**
 * Manages short-lived single-use QR pairing invites and long-lived signed device bearer tokens.
 */
export class PairingManager {
  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly secretStore: SecretStore
  ) {}

  createInvite(
    creator: FamilyMember,
    input: {
      memberId: string;
      deviceLabel: string;
      pairingBaseUrl: string;
      ttlMs?: number;
    }
  ): CreatedPairingInvite {
    if (creator.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: creator.id,
        action: 'pairing:create_invite',
        outcome: 'denied',
        riskTier: 2,
        reason: `Non-parent "${creator.id}" (${creator.role}) attempted to create a pairing invite.`,
      });
      throw new AccessDeniedError('Only parents can create device pairing invites.', {
        actorMemberId: creator.id,
      });
    }

    const targetMember = this.repository.getMember(input.memberId);
    if (!targetMember) {
      throw new Error(`Cannot create pairing invite for unknown member "${input.memberId}".`);
    }

    const deviceLabel = input.deviceLabel.trim();
    if (!deviceLabel) {
      throw new Error('Device label is required.');
    }

    const code = generateFormattedCode();
    const normalized = normalizeCode(code);
    const codeHash = sha256Hex(normalized);
    const codeHint = `${code.slice(0, 4)}-••••-${code.slice(-4)}`;
    const id = `inv_${crypto.randomUUID().slice(0, 10)}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + (input.ttlMs ?? DEFAULT_INVITE_TTL_MS)).toISOString();

    this.db.run(
      `INSERT INTO pairing_invites (id, code_hash, code_hint, member_id, device_label, created_by_member_id, expires_at, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [id, codeHash, codeHint, targetMember.id, deviceLabel, creator.id, expiresAt, createdAt]
    );

    const base = input.pairingBaseUrl.replace(/\/+$/, '');
    const pairingUrl = `${base}/mobile?pair=${encodeURIComponent(code)}`;
    const qrSvg = generateQrSvg(pairingUrl);

    this.repository.recordAudit({
      actorMemberId: creator.id,
      action: 'pairing:create_invite',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Created 10-minute pairing invite for "${targetMember.id}" (${deviceLabel}).`,
      metadata: { inviteId: id, targetMemberId: targetMember.id, deviceLabel, expiresAt },
    });

    return {
      invite: {
        id,
        codeHint,
        memberId: targetMember.id,
        deviceLabel,
        createdByMemberId: creator.id,
        expiresAt,
        consumedAt: null,
        createdAt,
      },
      code,
      pairingUrl,
      qrSvg,
    };
  }

  claimInvite(rawCode: string, deviceLabelOverride?: string): ClaimedDeviceSession {
    const normalized = normalizeCode(rawCode);
    if (normalized.length < 8) {
      throw new UnauthorizedError('Invalid pairing code.');
    }

    const codeHash = sha256Hex(normalized);
    const row = this.db.get<PairingInviteRow>(
      'SELECT * FROM pairing_invites WHERE code_hash = ?',
      [codeHash]
    );

    if (!row) {
      throw new UnauthorizedError('Pairing code not found or invalid.');
    }

    if (row.consumed_at) {
      throw new UnauthorizedError('Pairing code has already been used.');
    }

    if (Date.parse(row.expires_at) <= Date.now()) {
      throw new UnauthorizedError('Pairing code has expired.');
    }

    const member = this.repository.getMember(row.member_id);
    if (!member) {
      throw new UnauthorizedError('Target family member no longer exists.');
    }

    const now = new Date().toISOString();
    // Atomic single-use claim guard
    const claimResult = this.db.run(
      'UPDATE pairing_invites SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
      [now, row.id]
    );
    if (Number(claimResult.changes) === 0) {
      throw new UnauthorizedError('Pairing code has already been used.');
    }

    const deviceId = `dev_${crypto.randomUUID().slice(0, 10)}`;
    const finalLabel = deviceLabelOverride?.trim() || row.device_label;
    const token = this.mintSignedDeviceToken(deviceId, member.id);
    const tokenHash = sha256Hex(token);

    this.db.run(
      `INSERT INTO paired_devices (id, member_id, device_label, token_hash, created_by_member_id, last_seen_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      [deviceId, member.id, finalLabel, tokenHash, row.created_by_member_id, now, now]
    );

    this.repository.recordAudit({
      actorMemberId: member.id,
      action: 'pairing:claim',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Paired device "${finalLabel}" (${deviceId}) for member "${member.id}".`,
      metadata: { deviceId, inviteId: row.id, deviceLabel: finalLabel },
    });

    const deviceRow = this.db.get<PairedDeviceRow>(
      'SELECT * FROM paired_devices WHERE id = ?',
      [deviceId]
    )!;

    return {
      device: this.mapDeviceRow(deviceRow),
      member,
      token,
    };
  }

  authenticateBearerToken(token: string): { device: PairedDevice; member: FamilyMember } | null {
    const trimmed = token.trim();
    if (!this.verifySignedTokenFormat(trimmed)) {
      return null;
    }

    const tokenHash = sha256Hex(trimmed);
    const row = this.db.get<PairedDeviceRow>(
      'SELECT * FROM paired_devices WHERE token_hash = ? AND revoked_at IS NULL',
      [tokenHash]
    );
    if (!row) {
      return null;
    }

    const member = this.repository.getMember(row.member_id);
    if (!member) {
      return null;
    }

    const now = new Date().toISOString();
    this.db.run('UPDATE paired_devices SET last_seen_at = ? WHERE id = ?', [now, row.id]);

    return {
      device: { ...this.mapDeviceRow(row), lastSeenAt: now },
      member,
    };
  }

  listDevices(requester: FamilyMember): PairedDevice[] {
    if (requester.role !== 'parent') {
      throw new AccessDeniedError('Viewing paired devices is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }

    const rows = this.db.all<PairedDeviceRow>(
      'SELECT * FROM paired_devices ORDER BY created_at DESC'
    );
    return rows.map((r) => this.mapDeviceRow(r));
  }

  revokeDevice(requester: FamilyMember, deviceId: string): PairedDevice | null {
    if (requester.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: requester.id,
        action: 'pairing:revoke',
        outcome: 'denied',
        riskTier: 3,
        reason: `Non-parent "${requester.id}" attempted to revoke device "${deviceId}".`,
      });
      throw new AccessDeniedError('Revoking paired devices is restricted to parents.', {
        actorMemberId: requester.id,
      });
    }

    const existing = this.db.get<PairedDeviceRow>(
      'SELECT * FROM paired_devices WHERE id = ?',
      [deviceId]
    );
    if (!existing) {
      return null;
    }

    const now = new Date().toISOString();
    this.db.run('UPDATE paired_devices SET revoked_at = ? WHERE id = ?', [now, deviceId]);

    this.repository.recordAudit({
      actorMemberId: requester.id,
      action: 'pairing:revoke',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Revoked paired device "${existing.device_label}" (${deviceId}) belonging to "${existing.member_id}".`,
      metadata: { deviceId, targetMemberId: existing.member_id },
    });

    return this.mapDeviceRow({ ...existing, revoked_at: now });
  }

  private mintSignedDeviceToken(deviceId: string, memberId: string): string {
    const nonce = crypto.randomBytes(24).toString('hex');
    const payload = `fos_dev.${deviceId}.${memberId}.${nonce}`;
    const sig = crypto
      .createHmac('sha256', this.secretStore.getSigningKey('device-token-signing'))
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  private verifySignedTokenFormat(token: string): boolean {
    const parts = token.split('.');
    if (parts.length !== 5 || parts[0] !== 'fos_dev') {
      return false;
    }
    const payload = parts.slice(0, 4).join('.');
    const providedSig = parts[4]!;
    const expectedSig = crypto
      .createHmac('sha256', this.secretStore.getSigningKey('device-token-signing'))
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

  private mapDeviceRow(row: PairedDeviceRow): PairedDevice {
    return {
      id: row.id,
      memberId: row.member_id,
      deviceLabel: row.device_label,
      createdByMemberId: row.created_by_member_id,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
    };
  }
}
