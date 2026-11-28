import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import {
  BackupConfigSchema,
  type BackupArchiveInfo,
  type BackupConfig,
  type BackupRestoreResult,
  type BackupRunResult,
  type BackupStatusResponse,
  type FamilyMember,
  type RealtimeEventType,
  type SpaceId,
} from '@family-os/shared';
import type { AutomationEngine } from '../automations/automation-engine.js';
import type { SqliteAdapter } from '../db/sqlite.js';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SecretStore } from '../secrets/secret-store.js';

export class BackupIntegrityError extends Error {
  public readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'BackupIntegrityError';
  }
}

export interface BackupEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

interface BackupArchiveHeader {
  version: 1;
  cipher: 'aes-256-gcm';
  kdf: 'scrypt';
  kdfParams: { N: number; r: number; p: number; keyLen: number };
  salt: string;
  iv: string;
  createdAt: string;
}

interface BackupManifestEntry {
  relPath: string;
  sizeBytes: number;
  sha256: string;
}

interface BackupManifest {
  version: 1;
  createdAt: string;
  entries: BackupManifestEntry[];
  manifestSha256: string;
}

interface PersistedBackupLastStatus {
  lastBackupAt: string | null;
  lastBackupSizeBytes: number | null;
  lastBackupStatus: 'never' | 'succeeded' | 'failed';
  lastBackupPath: string | null;
  lastError: string | null;
}

const BACKUP_MAGIC = Buffer.from('FOSBAK01', 'ascii');
const DEFAULT_SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 32 } as const;
const BACKUP_CONFIG_KEY = 'backup_config';
const BACKUP_STATUS_KEY = 'backup_last_status';
const BACKUP_SECRET_KEY = 'backup:scheduled_passphrase';
export const SCHEDULED_BACKUP_PROMPT_PREFIX = '[SYSTEM:ENCRYPTED_BACKUP]';
const NIGHTLY_BACKUP_AUTOMATION_NAME = 'Nightly Encrypted Backup';

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function formatArchiveTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, '');
}

function isAllowedArchiveRelPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || path.isAbsolute(relPath)) {
    return false;
  }
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    return false;
  }
  if (relPath === 'household.db' || relPath === 'secrets.enc.json' || relPath === 'master.key') {
    return true;
  }
  return relPath.startsWith('bots/') || relPath.startsWith('vault/');
}

function collectFilesRecursive(dir: string, relPrefix: string): Array<{ relPath: string; absPath: string }> {
  if (!fs.existsSync(dir)) return [];
  const results: Array<{ relPath: string; absPath: string }> = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const absPath = path.join(dir, entry.name);
    const relPath = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(absPath, relPath));
    } else if (entry.isFile()) {
      results.push({ relPath, absPath });
    }
  }
  return results;
}

/**
 * Full-Household Encrypted Backup & Verified Restore Manager.
 *
 * - Captures `household.db` consistently via Node's SQLite online backup API (`node:sqlite` `backup()`),
 *   plus `bots/`, `vault/`, `secrets.enc.json`, and `master.key`.
 * - Encrypts the gzipped bundle into a single `.fosbak` archive using AES-256-GCM with an
 *   scrypt-derived key from a parent-provided passphrase (never stored in plaintext).
 * - Validates AAD, GCM auth tag, manifest SHA-256 checksums, per-file SHA-256 hashes, and SQLite
 *   `PRAGMA integrity_check` BEFORE replacing any live data, while keeping a pre-restore safety copy.
 */
export class BackupManager {
  private readonly clock: () => Date;
  private automationEngine?: AutomationEngine;
  private eventSink?: BackupEventSink;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    private readonly secretStore: SecretStore,
    private readonly dataDir: string,
    options?: {
      automationEngine?: AutomationEngine;
      eventSink?: BackupEventSink;
      clock?: () => Date;
    }
  ) {
    this.automationEngine = options?.automationEngine;
    this.eventSink = options?.eventSink;
    this.clock = options?.clock ?? (() => new Date());
  }

  attachAutomationEngine(engine: AutomationEngine): void {
    this.automationEngine = engine;
  }

  attachEventSink(sink: BackupEventSink): void {
    this.eventSink = sink;
  }

  private now(override?: Date): Date {
    return override ?? this.clock();
  }

  private requireParent(actor: FamilyMember, action: string): void {
    if (actor.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: actor.id,
        action,
        outcome: 'denied',
        riskTier: 3,
        reason: `Parents-only backup operation "${action}" denied for "${actor.id}" (${actor.role}).`,
      });
      throw new AccessDeniedError(`Backup action "${action}" is restricted to parents.`, {
        actorMemberId: actor.id,
      });
    }
  }

  getConfig(): BackupConfig {
    const raw = this.repository.getHubSetting<Partial<BackupConfig>>(BACKUP_CONFIG_KEY, {});
    return BackupConfigSchema.parse({
      targetDir: raw.targetDir ?? path.join(this.dataDir, 'backups'),
      enabled: raw.enabled ?? false,
      cronExpr: raw.cronExpr ?? '0 2 * * *',
      retentionCount: raw.retentionCount ?? 7,
      hasStoredPassphrase: this.secretStore.hasSecret(BACKUP_SECRET_KEY),
      updatedAt: raw.updatedAt ?? null,
    });
  }

  updateConfig(
    parent: FamilyMember,
    input: {
      targetDir?: string;
      enabled?: boolean;
      cronExpr?: string;
      retentionCount?: number;
      passphrase?: string;
    }
  ): BackupConfig {
    this.requireParent(parent, 'backup:config:update');
    const current = this.getConfig();
    const nowIso = this.now().toISOString();

    if (typeof input.passphrase === 'string' && input.passphrase.trim().length > 0) {
      // Encrypted at rest via AES-256-GCM SecretStore — never stored in plaintext or SQLite
      this.secretStore.setSecret(BACKUP_SECRET_KEY, input.passphrase.trim());
    }

    const nextStored = {
      targetDir: input.targetDir?.trim() || current.targetDir,
      enabled: input.enabled ?? current.enabled,
      cronExpr: input.cronExpr?.trim() || current.cronExpr,
      retentionCount: input.retentionCount ?? current.retentionCount,
      updatedAt: nowIso,
    };

    const validated = BackupConfigSchema.parse({
      ...nextStored,
      hasStoredPassphrase: this.secretStore.hasSecret(BACKUP_SECRET_KEY),
    });

    this.repository.setHubSetting(BACKUP_CONFIG_KEY, {
      targetDir: validated.targetDir,
      enabled: validated.enabled,
      cronExpr: validated.cronExpr,
      retentionCount: validated.retentionCount,
      updatedAt: validated.updatedAt,
    });

    this.syncNightlyCronAutomation(parent, validated);

    this.repository.recordAudit({
      actorMemberId: parent.id,
      spaceId: 'family:parents',
      action: 'backup:config:update',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Updated encrypted backup config (enabled=${validated.enabled}, retention=${validated.retentionCount}).`,
      metadata: {
        targetDir: validated.targetDir,
        enabled: validated.enabled,
        cronExpr: validated.cronExpr,
        retentionCount: validated.retentionCount,
        hasStoredPassphrase: validated.hasStoredPassphrase,
      },
    });

    return validated;
  }

  getStatus(parent: FamilyMember): BackupStatusResponse {
    this.requireParent(parent, 'backup:status');
    const config = this.getConfig();
    const last = this.repository.getHubSetting<PersistedBackupLastStatus>(BACKUP_STATUS_KEY, {
      lastBackupAt: null,
      lastBackupSizeBytes: null,
      lastBackupStatus: 'never',
      lastBackupPath: null,
      lastError: null,
    });

    const archives = this.listArchivesInDir(config.targetDir);

    return {
      config,
      lastBackupAt: last.lastBackupAt,
      lastBackupSizeBytes: last.lastBackupSizeBytes,
      lastBackupStatus: last.lastBackupStatus,
      lastBackupPath: last.lastBackupPath,
      lastError: last.lastError,
      archives,
    };
  }

  async createBackup(
    parent: FamilyMember,
    options?: {
      passphrase?: string;
      targetDir?: string;
      retentionCount?: number;
      trigger?: 'manual' | 'scheduled';
      now?: Date;
    }
  ): Promise<BackupRunResult> {
    this.requireParent(parent, 'backup:create');

    const config = this.getConfig();
    const passphrase =
      options?.passphrase?.trim() || this.secretStore.getSecret(BACKUP_SECRET_KEY) || '';
    if (!passphrase) {
      throw new Error('A backup passphrase is required to encrypt the household archive.');
    }

    const targetDir = path.resolve(options?.targetDir?.trim() || config.targetDir);
    const retentionCount = Math.max(1, Math.min(100, options?.retentionCount ?? config.retentionCount));
    const currentNow = this.now(options?.now);
    const createdAt = currentNow.toISOString();
    const trigger = options?.trigger ?? 'manual';

    fs.mkdirSync(targetDir, { recursive: true });
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'family-os-bak-'));

    try {
      // 1. Snapshot household.db safely using SQLite online backup API
      const snapshotDbPath = path.join(stagingDir, 'household.db');
      await this.db.backupTo(snapshotDbPath);

      const entries: Array<{ relPath: string; bytes: Buffer }> = [];
      entries.push({
        relPath: 'household.db',
        bytes: fs.readFileSync(snapshotDbPath),
      });

      const secretsPath = path.join(this.dataDir, 'secrets.enc.json');
      if (fs.existsSync(secretsPath)) {
        entries.push({
          relPath: 'secrets.enc.json',
          bytes: fs.readFileSync(secretsPath),
        });
      }

      const masterKeyPath = path.join(this.dataDir, 'master.key');
      if (fs.existsSync(masterKeyPath)) {
        entries.push({
          relPath: 'master.key',
          bytes: fs.readFileSync(masterKeyPath),
        });
      }

      for (const file of collectFilesRecursive(path.join(this.dataDir, 'bots'), 'bots')) {
        entries.push({ relPath: file.relPath, bytes: fs.readFileSync(file.absPath) });
      }
      for (const file of collectFilesRecursive(path.join(this.dataDir, 'vault'), 'vault')) {
        entries.push({ relPath: file.relPath, bytes: fs.readFileSync(file.absPath) });
      }

      const manifestEntries: BackupManifestEntry[] = entries.map((e) => ({
        relPath: e.relPath,
        sizeBytes: e.bytes.byteLength,
        sha256: sha256Buffer(e.bytes),
      }));

      const manifestSha256 = sha256Buffer(
        Buffer.from(JSON.stringify(manifestEntries), 'utf8')
      );

      const manifest: BackupManifest = {
        version: 1,
        createdAt,
        entries: manifestEntries,
        manifestSha256,
      };

      const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
      const manifestLenBuf = Buffer.allocUnsafe(4);
      manifestLenBuf.writeUInt32BE(manifestBuf.byteLength, 0);

      const plainBundle = Buffer.concat([
        manifestLenBuf,
        manifestBuf,
        ...entries.map((e) => e.bytes),
      ]);
      const compressed = zlib.gzipSync(plainBundle);

      // 2. Derive key with scrypt and encrypt with AES-256-GCM + AAD
      const salt = crypto.randomBytes(32);
      const iv = crypto.randomBytes(12);
      const derivedKey = crypto.scryptSync(
        passphrase,
        salt,
        DEFAULT_SCRYPT.keyLen,
        { N: DEFAULT_SCRYPT.N, r: DEFAULT_SCRYPT.r, p: DEFAULT_SCRYPT.p }
      );

      const header: BackupArchiveHeader = {
        version: 1,
        cipher: 'aes-256-gcm',
        kdf: 'scrypt',
        kdfParams: { ...DEFAULT_SCRYPT },
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        createdAt,
      };
      const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
      const headerLenBuf = Buffer.allocUnsafe(4);
      headerLenBuf.writeUInt32BE(headerBuf.byteLength, 0);
      const aad = Buffer.concat([BACKUP_MAGIC, headerLenBuf, headerBuf]);

      const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
      const authTag = cipher.getAuthTag();

      const archiveBytes = Buffer.concat([aad, authTag, ciphertext]);

      const rand = crypto.randomBytes(2).toString('hex');
      const filename = `family-os-backup-${formatArchiveTimestamp(currentNow)}-${rand}.fosbak`;
      const archivePath = path.join(targetDir, filename);
      const tmpWritePath = `${archivePath}.tmp-${process.pid}`;

      fs.writeFileSync(tmpWritePath, archiveBytes, { mode: 0o600 });
      fs.renameSync(tmpWritePath, archivePath);

      const deletedBackups = this.applyRetention(targetDir, retentionCount);

      this.repository.setHubSetting(BACKUP_STATUS_KEY, {
        lastBackupAt: createdAt,
        lastBackupSizeBytes: archiveBytes.byteLength,
        lastBackupStatus: 'succeeded',
        lastBackupPath: archivePath,
        lastError: null,
      } satisfies PersistedBackupLastStatus);

      this.repository.recordAudit({
        actorMemberId: parent.id,
        spaceId: 'family:parents',
        action: 'backup:create',
        outcome: 'allowed',
        riskTier: 2,
        reason: `Created encrypted backup "${filename}" (${archiveBytes.byteLength} bytes, ${entries.length} files, trigger=${trigger}).`,
        metadata: {
          filename,
          archivePath,
          sizeBytes: archiveBytes.byteLength,
          fileCount: entries.length,
          trigger,
          deletedBackups,
        },
      });

      this.eventSink?.emitSpaceEvent({
        type: 'backup.completed',
        spaceId: 'family:parents',
        payload: {
          filename,
          archivePath,
          sizeBytes: archiveBytes.byteLength,
          fileCount: entries.length,
          createdAt,
          trigger,
        },
      });

      return {
        archivePath,
        filename,
        sizeBytes: archiveBytes.byteLength,
        fileCount: entries.length,
        createdAt,
        deletedBackups,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Encrypted backup failed.';
      this.repository.setHubSetting(BACKUP_STATUS_KEY, {
        lastBackupAt: createdAt,
        lastBackupSizeBytes: null,
        lastBackupStatus: 'failed',
        lastBackupPath: null,
        lastError: msg,
      } satisfies PersistedBackupLastStatus);
      throw err;
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  verifyArchive(
    parent: FamilyMember,
    archivePath: string,
    passphrase: string
  ): {
    valid: true;
    createdAt: string;
    entryCount: number;
    entries: BackupManifestEntry[];
  } {
    this.requireParent(parent, 'backup:verify');
    const decoded = this.decryptAndVerifyArchive(archivePath, passphrase);
    return {
      valid: true,
      createdAt: decoded.manifest.createdAt,
      entryCount: decoded.entries.length,
      entries: decoded.manifest.entries,
    };
  }

  async restoreBackup(
    parent: FamilyMember,
    options: {
      archivePath: string;
      passphrase: string;
      now?: Date;
    }
  ): Promise<BackupRestoreResult> {
    this.requireParent(parent, 'backup:restore');

    const decoded = this.decryptAndVerifyArchive(options.archivePath, options.passphrase);
    const currentNow = this.now(options.now);
    const restoredAt = currentNow.toISOString();

    const safetyCopyDir = path.join(
      this.dataDir,
      `restore-safety-${formatArchiveTimestamp(currentNow)}-${crypto.randomBytes(2).toString('hex')}`
    );
    fs.mkdirSync(safetyCopyDir, { recursive: true });

    // 1. Preserve a full safety copy of current live state before touching anything
    const safetyDbPath = path.join(safetyCopyDir, 'household.db');
    await this.db.backupTo(safetyDbPath);

    for (const fileName of ['secrets.enc.json', 'master.key']) {
      const src = path.join(this.dataDir, fileName);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(safetyCopyDir, fileName));
      }
    }
    for (const dirName of ['bots', 'vault']) {
      const srcDir = path.join(this.dataDir, dirName);
      if (fs.existsSync(srcDir)) {
        fs.cpSync(srcDir, path.join(safetyCopyDir, dirName), { recursive: true });
      }
    }

    // 2. Close SQLite handles cleanly (essential on Windows before replacing household.db)
    this.db.close();

    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const dbFile = path.join(this.dataDir, `household.db${suffix}`);
        if (fs.existsSync(dbFile)) {
          fs.rmSync(dbFile, { force: true });
        }
      }

      for (const dirName of ['bots', 'vault']) {
        const targetSubDir = path.join(this.dataDir, dirName);
        if (fs.existsSync(targetSubDir)) {
          fs.rmSync(targetSubDir, { recursive: true, force: true });
        }
      }

      for (const entry of decoded.entries) {
        const destPath = path.join(this.dataDir, ...entry.relPath.split('/'));
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, entry.bytes, { mode: 0o600 });
      }

      this.db.reopen();
      this.secretStore.reloadMasterKey();
    } catch (err) {
      // Roll back to pre-restore safety copy on any filesystem/DB error
      try {
        for (const suffix of ['', '-wal', '-shm']) {
          const dbFile = path.join(this.dataDir, `household.db${suffix}`);
          if (fs.existsSync(dbFile)) fs.rmSync(dbFile, { force: true });
        }
        if (fs.existsSync(safetyDbPath)) {
          fs.copyFileSync(safetyDbPath, path.join(this.dataDir, 'household.db'));
        }
        for (const fileName of ['secrets.enc.json', 'master.key']) {
          const safeFile = path.join(safetyCopyDir, fileName);
          if (fs.existsSync(safeFile)) {
            fs.copyFileSync(safeFile, path.join(this.dataDir, fileName));
          }
        }
        for (const dirName of ['bots', 'vault']) {
          const liveDir = path.join(this.dataDir, dirName);
          const safeDir = path.join(safetyCopyDir, dirName);
          if (fs.existsSync(liveDir)) fs.rmSync(liveDir, { recursive: true, force: true });
          if (fs.existsSync(safeDir)) fs.cpSync(safeDir, liveDir, { recursive: true });
        }
        this.db.reopen();
        this.secretStore.reloadMasterKey();
      } catch {
        // Best-effort rollback
      }
      throw err;
    }

    this.repository.recordAudit({
      actorMemberId: parent.id,
      spaceId: 'family:parents',
      action: 'backup:restore',
      outcome: 'allowed',
      riskTier: 3,
      reason: `Restored household state from verified encrypted archive "${path.basename(options.archivePath)}" (${decoded.entries.length} entries).`,
      metadata: {
        archivePath: options.archivePath,
        safetyCopyDir,
        restoredEntries: decoded.entries.length,
      },
    });

    return {
      restored: true,
      archivePath: options.archivePath,
      safetyCopyDir,
      restoredEntries: decoded.entries.length,
      restoredAt,
    };
  }

  private decryptAndVerifyArchive(
    rawArchivePath: string,
    passphrase: string
  ): {
    header: BackupArchiveHeader;
    manifest: BackupManifest;
    entries: Array<{ relPath: string; bytes: Buffer }>;
  } {
    const trimmedPassphrase = passphrase.trim();
    if (!trimmedPassphrase) {
      throw new BackupIntegrityError('Backup passphrase is required.');
    }

    const archivePath = path.resolve(rawArchivePath);
    if (!fs.existsSync(archivePath)) {
      throw new BackupIntegrityError(`Backup archive not found at "${archivePath}".`);
    }

    const raw = fs.readFileSync(archivePath);
    const minPrefix = BACKUP_MAGIC.byteLength + 4 + 16;
    if (
      raw.byteLength < minPrefix ||
      !raw.subarray(0, BACKUP_MAGIC.byteLength).equals(BACKUP_MAGIC)
    ) {
      throw new BackupIntegrityError('Invalid backup archive header magic.');
    }

    const headerLen = raw.readUInt32BE(BACKUP_MAGIC.byteLength);
    const headerStart = BACKUP_MAGIC.byteLength + 4;
    const headerEnd = headerStart + headerLen;
    if (headerLen <= 0 || headerEnd + 16 >= raw.byteLength) {
      throw new BackupIntegrityError('Corrupted backup archive header length.');
    }

    let header: BackupArchiveHeader;
    try {
      header = JSON.parse(raw.subarray(headerStart, headerEnd).toString('utf8')) as BackupArchiveHeader;
    } catch {
      throw new BackupIntegrityError('Corrupted backup archive JSON header.');
    }

    if (
      header.version !== 1 ||
      header.cipher !== 'aes-256-gcm' ||
      header.kdf !== 'scrypt' ||
      !header.salt ||
      !header.iv
    ) {
      throw new BackupIntegrityError('Unsupported backup archive cipher or KDF metadata.');
    }

    const aad = raw.subarray(0, headerEnd);
    const authTag = raw.subarray(headerEnd, headerEnd + 16);
    const ciphertext = raw.subarray(headerEnd + 16);

    const salt = Buffer.from(header.salt, 'base64');
    const iv = Buffer.from(header.iv, 'base64');
    const keyLen = header.kdfParams?.keyLen ?? 32;
    const derivedKey = crypto.scryptSync(trimmedPassphrase, salt, keyLen, {
      N: header.kdfParams?.N ?? DEFAULT_SCRYPT.N,
      r: header.kdfParams?.r ?? DEFAULT_SCRYPT.r,
      p: header.kdfParams?.p ?? DEFAULT_SCRYPT.p,
    });

    let compressed: Buffer;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new BackupIntegrityError(
        'Backup decryption failed: wrong passphrase or tampered archive.'
      );
    }

    let plainBundle: Buffer;
    try {
      plainBundle = zlib.gunzipSync(compressed);
    } catch {
      throw new BackupIntegrityError('Corrupted compressed payload inside backup archive.');
    }

    if (plainBundle.byteLength < 4) {
      throw new BackupIntegrityError('Truncated backup bundle payload.');
    }

    const manifestLen = plainBundle.readUInt32BE(0);
    const manifestEnd = 4 + manifestLen;
    if (manifestLen <= 0 || manifestEnd > plainBundle.byteLength) {
      throw new BackupIntegrityError('Invalid backup manifest length.');
    }

    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(plainBundle.subarray(4, manifestEnd).toString('utf8')) as BackupManifest;
    } catch {
      throw new BackupIntegrityError('Invalid backup manifest JSON.');
    }

    const computedManifestSha = sha256Buffer(
      Buffer.from(JSON.stringify(manifest.entries), 'utf8')
    );
    if (computedManifestSha !== manifest.manifestSha256) {
      throw new BackupIntegrityError('Backup manifest checksum verification failed.');
    }

    let offset = manifestEnd;
    const entries: Array<{ relPath: string; bytes: Buffer }> = [];

    for (const item of manifest.entries) {
      if (!isAllowedArchiveRelPath(item.relPath)) {
        throw new BackupIntegrityError(`Unsafe archive entry path "${item.relPath}".`);
      }
      const nextOffset = offset + item.sizeBytes;
      if (item.sizeBytes < 0 || nextOffset > plainBundle.byteLength) {
        throw new BackupIntegrityError(`Truncated entry "${item.relPath}" in backup archive.`);
      }
      const bytes = plainBundle.subarray(offset, nextOffset);
      offset = nextOffset;

      if (sha256Buffer(bytes) !== item.sha256) {
        throw new BackupIntegrityError(
          `Checksum mismatch for backup entry "${item.relPath}".`
        );
      }
      entries.push({ relPath: item.relPath, bytes });
    }

    if (offset !== plainBundle.byteLength) {
      throw new BackupIntegrityError('Trailing unexpected bytes in backup archive bundle.');
    }

    const dbEntry = entries.find((e) => e.relPath === 'household.db');
    if (!dbEntry) {
      throw new BackupIntegrityError('Backup archive is missing household.db.');
    }
    const sqliteMagic = Buffer.from('SQLite format 3\0', 'ascii');
    if (
      dbEntry.bytes.byteLength < sqliteMagic.byteLength ||
      !dbEntry.bytes.subarray(0, sqliteMagic.byteLength).equals(sqliteMagic)
    ) {
      throw new BackupIntegrityError('Archived household.db failed SQLite header check.');
    }

    const verifyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'family-os-verify-'));
    const verifyDbPath = path.join(verifyTmpDir, 'verify.db');
    try {
      fs.writeFileSync(verifyDbPath, dbEntry.bytes);
      const checkDb = new DatabaseSync(verifyDbPath, { readOnly: true });
      try {
        const res = checkDb.prepare('PRAGMA integrity_check;').get() as
          | { integrity_check?: string }
          | undefined;
        if (res?.integrity_check !== 'ok') {
          throw new BackupIntegrityError(
            `Archived household.db failed SQLite integrity_check: ${String(res?.integrity_check)}`
          );
        }
      } finally {
        checkDb.close();
      }
    } finally {
      fs.rmSync(verifyTmpDir, { recursive: true, force: true });
    }

    return { header, manifest, entries };
  }

  private listArchivesInDir(targetDir: string): BackupArchiveInfo[] {
    if (!targetDir || !fs.existsSync(targetDir)) return [];
    const names = fs
      .readdirSync(targetDir)
      .filter((name) => name.startsWith('family-os-backup-') && name.endsWith('.fosbak'));

    const infos: BackupArchiveInfo[] = [];
    for (const filename of names) {
      const archivePath = path.join(targetDir, filename);
      const stat = fs.statSync(archivePath);
      if (!stat.isFile()) continue;
      infos.push({
        filename,
        archivePath,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
      });
    }

    // Sort newest first by filename timestamp (lexicographic descending) then mtime
    return infos.sort((a, b) => b.filename.localeCompare(a.filename));
  }

  private applyRetention(targetDir: string, retentionCount: number): string[] {
    const archives = this.listArchivesInDir(targetDir);
    const deleted: string[] = [];
    if (archives.length <= retentionCount) return deleted;

    for (const stale of archives.slice(retentionCount)) {
      if (fs.existsSync(stale.archivePath)) {
        fs.unlinkSync(stale.archivePath);
        deleted.push(stale.filename);
      }
    }
    return deleted;
  }

  private syncNightlyCronAutomation(parent: FamilyMember, config: BackupConfig): void {
    if (!this.automationEngine) return;

    const existing = this.automationEngine
      .listAutomations(parent, 'family:parents')
      .find((a) => a.prompt.startsWith(SCHEDULED_BACKUP_PROMPT_PREFIX));

    const prompt = `${SCHEDULED_BACKUP_PROMPT_PREFIX} Automated encrypted backup to ${config.targetDir}`;

    if (existing) {
      this.automationEngine.updateAutomation(parent, existing.id, {
        name: NIGHTLY_BACKUP_AUTOMATION_NAME,
        cronExpr: config.cronExpr,
        prompt,
        enabled: config.enabled,
      });
      return;
    }

    if (config.enabled) {
      this.automationEngine.createAutomation(parent, {
        kind: 'cron',
        botId: 'household-cfo',
        spaceId: 'family:parents',
        name: NIGHTLY_BACKUP_AUTOMATION_NAME,
        cronExpr: config.cronExpr,
        prompt,
        enabled: true,
        once: false,
      });
    }
  }
}
