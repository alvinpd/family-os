import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeEffectiveSpaces,
  resolveMemberPermittedSpaces,
  type BotManifest,
  type FamilyMember,
  type RealtimeEventType,
  type SpaceId,
  type VaultDocument,
} from '@family-os/shared';
import type { SqliteAdapter } from '../db/sqlite.js';
import type { HubEventBus } from '../automations/event-bus.js';
import {
  AccessDeniedError,
  NotFoundError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SecretStore } from '../secrets/secret-store.js';
import {
  extractDocumentMetadata,
  extractDocumentMetadataSync,
  type VaultExtractionResult,
  type VaultOcrExtractorHook,
} from './extractor.js';

export interface VaultSpaceEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

interface VaultDocumentRow {
  id: string;
  space_id: SpaceId;
  uploaded_by: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  encrypted_rel_path: string;
  extracted_text: string;
  tags_json: string;
  metadata_json: string;
  created_at: string;
  snippet?: string | null;
}

const VAULT_FILE_MAGIC = Buffer.from('FOSV1', 'ascii');

/**
 * Sanitizes free-text user search queries into safe FTS5 MATCH tokens.
 */
export function buildFts5Query(rawQuery: string): string | null {
  const tokens = rawQuery.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, '')}"*`).join(' AND ');
}

/**
 * Encrypted Space-Scoped File Vault with SQLite FTS5 indexing.
 *
 * - Encrypts content-addressed blobs at `<dataDir>/vault/<sha256>.enc` with AES-256-GCM.
 * - Plaintext file bytes are NEVER written to disk inside `<dataDir>/vault/`.
 * - Every list, FTS5 search, download, upload, and delete strictly enforces `EffectiveSpaces`.
 */
export class EncryptedVault {
  public readonly vaultDir: string;
  private readonly encryptionKey: Buffer;
  private ocrHook?: VaultOcrExtractorHook;

  constructor(
    private readonly db: SqliteAdapter,
    private readonly repository: PolicyRepository,
    secretStore: SecretStore,
    private readonly dataDir: string,
    private readonly eventBus?: HubEventBus,
    private readonly eventSink?: VaultSpaceEventSink
  ) {
    this.vaultDir = path.join(this.dataDir, 'vault');
    this.encryptionKey = secretStore.deriveSubkey('file-vault-aes-256-gcm');
  }

  setOcrExtractor(hook: VaultOcrExtractorHook | undefined): void {
    this.ocrHook = hook;
  }

  hasSha256InSpace(spaceId: SpaceId, sha256: string): boolean {
    const row = this.db.get<{ id: string }>(
      'SELECT id FROM vault_documents WHERE space_id = ? AND sha256 = ? LIMIT 1',
      [spaceId, sha256]
    );
    return Boolean(row);
  }

  async uploadDocument(
    member: FamilyMember,
    input: {
      filename: string;
      mimeType: string;
      spaceId: SpaceId;
      content: Buffer;
      tags?: string[];
      metadata?: Record<string, unknown>;
    },
    options?: {
      bot?: BotManifest;
      emitEvent?: boolean;
    }
  ): Promise<VaultDocument> {
    this.assertUploadAllowed(member, input.spaceId, options?.bot);

    const extraction = await extractDocumentMetadata({
      filename: input.filename,
      mimeType: input.mimeType,
      buffer: input.content,
      tags: input.tags,
      metadata: input.metadata,
      ocrHook: this.ocrHook,
    });

    const doc = this.persistEncryptedDocument(member, input, extraction, options?.bot);

    if (options?.emitEvent !== false) {
      this.eventSink?.emitSpaceEvent({
        type: 'vault.updated',
        spaceId: doc.spaceId,
        payload: { action: 'uploaded', document: doc },
      });

      if (this.eventBus) {
        await this.eventBus.emit('vault.file_uploaded', {
          documentId: doc.id,
          spaceId: doc.spaceId,
          filename: doc.filename,
          mimeType: doc.mimeType,
          uploadedBy: doc.uploadedBy,
          tags: doc.tags,
          metadata: doc.metadata,
        });
      }
    }

    return doc;
  }

  /**
   * Synchronous vault write helper for deterministic demo seeding (emits no automation events).
   */
  seedDocumentSync(
    member: FamilyMember,
    input: {
      filename: string;
      mimeType: string;
      spaceId: SpaceId;
      content: Buffer;
      tags?: string[];
      metadata?: Record<string, unknown>;
    }
  ): VaultDocument {
    this.assertUploadAllowed(member, input.spaceId);
    const extraction = extractDocumentMetadataSync({
      filename: input.filename,
      mimeType: input.mimeType,
      buffer: input.content,
      tags: input.tags,
      metadata: input.metadata,
    });
    return this.persistEncryptedDocument(member, input, extraction);
  }

  private assertUploadAllowed(
    member: FamilyMember,
    spaceId: SpaceId,
    bot?: BotManifest
  ): void {
    if (bot?.id === 'tutor') {
      this.repository.recordAudit({
        actorMemberId: member.id,
        botId: bot.id,
        spaceId,
        action: 'vault:upload',
        outcome: 'denied',
        riskTier: 2,
        reason: 'Study Tutor bot is restricted from performing File Vault writes.',
      });
      throw new AccessDeniedError(
        'Study Tutor bot is restricted from performing File Vault writes.',
        {
          actorMemberId: member.id,
          botId: bot.id,
          spaceId,
        }
      );
    }

    if (member.role === 'kiosk') {
      this.repository.recordAudit({
        actorMemberId: member.id,
        botId: bot?.id ?? null,
        spaceId,
        action: 'vault:upload',
        outcome: 'denied',
        riskTier: 1,
        reason: 'Kiosk profiles cannot upload documents to the File Vault.',
      });
      throw new AccessDeniedError('Kiosk profiles cannot upload documents to the File Vault.', {
        actorMemberId: member.id,
        spaceId,
      });
    }

    const allowedSpaces = bot
      ? computeEffectiveSpaces({ member, bot, activeSpace: spaceId })
      : resolveMemberPermittedSpaces(member);

    if (!allowedSpaces.includes(spaceId)) {
      const reason = `Member "${member.id}" (${member.role}) cannot upload documents into space "${spaceId}".`;
      this.repository.recordAudit({
        actorMemberId: member.id,
        botId: bot?.id ?? null,
        spaceId,
        action: 'vault:upload',
        outcome: 'denied',
        riskTier: 1,
        reason,
      });
      throw new AccessDeniedError(reason, {
        actorMemberId: member.id,
        botId: bot?.id,
        spaceId,
      });
    }
  }

  private persistEncryptedDocument(
    member: FamilyMember,
    input: {
      filename: string;
      mimeType: string;
      spaceId: SpaceId;
      content: Buffer;
    },
    extraction: VaultExtractionResult,
    bot?: BotManifest
  ): VaultDocument {
    const sha256 = crypto.createHash('sha256').update(input.content).digest('hex');
    const relPath = `vault/${sha256}.enc`;
    const absPath = path.join(this.dataDir, relPath);

    fs.mkdirSync(this.vaultDir, { recursive: true });
    if (!fs.existsSync(absPath)) {
      const encryptedBlob = this.encryptBuffer(input.content);
      fs.writeFileSync(absPath, encryptedBlob, { mode: 0o600 });
      try {
        fs.chmodSync(absPath, 0o600);
      } catch {
        // Best-effort on Windows
      }
    }

    const id = `doc_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const safeFilename = path.basename(input.filename).trim() || 'document.bin';

    this.db.run(
      `INSERT INTO vault_documents (
        id, space_id, uploaded_by, filename, mime_type, size_bytes, sha256,
        encrypted_rel_path, extracted_text, tags_json, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.spaceId,
        member.id,
        safeFilename,
        input.mimeType,
        input.content.byteLength,
        sha256,
        relPath,
        extraction.extractedText,
        JSON.stringify(extraction.tags),
        JSON.stringify(extraction.metadata),
        now,
      ]
    );

    this.db.run(
      `INSERT INTO vault_fts (doc_id, filename, extracted_text, tags) VALUES (?, ?, ?, ?)`,
      [id, safeFilename, extraction.extractedText, extraction.tags.join(' ')]
    );

    this.repository.recordAudit({
      actorMemberId: member.id,
      botId: bot?.id ?? null,
      spaceId: input.spaceId,
      action: 'vault:upload',
      outcome: 'allowed',
      riskTier: 1,
      reason: `Encrypted and indexed "${safeFilename}" (${input.content.byteLength} bytes) in "${input.spaceId}".`,
      metadata: {
        documentId: id,
        sha256,
        tags: extraction.tags,
      },
    });

    return this.mapRow(
      this.db.get<VaultDocumentRow>('SELECT * FROM vault_documents WHERE id = ?', [id])!
    );
  }

  listDocuments(
    member: FamilyMember,
    options?: {
      spaceId?: SpaceId;
      query?: string;
      bot?: BotManifest;
    }
  ): VaultDocument[] {
    const memberSpaces = resolveMemberPermittedSpaces(member);
    let effectiveSpaces = memberSpaces;

    if (options?.bot) {
      const botSet = new Set(options.bot.max_clearance);
      effectiveSpaces = memberSpaces.filter((s) => botSet.has(s));
    }

    if (options?.spaceId) {
      if (!effectiveSpaces.includes(options.spaceId)) {
        const reason = `Access denied to vault space "${options.spaceId}" for member "${member.id}" (${member.role}).`;
        this.repository.recordAudit({
          actorMemberId: member.id,
          botId: options?.bot?.id ?? null,
          spaceId: options.spaceId,
          action: 'vault:list',
          outcome: 'denied',
          riskTier: 0,
          reason,
        });
        throw new AccessDeniedError(reason, {
          actorMemberId: member.id,
          botId: options?.bot?.id,
          spaceId: options.spaceId,
        });
      }
      effectiveSpaces = [options.spaceId];
    }

    if (effectiveSpaces.length === 0) {
      return [];
    }

    const placeholders = effectiveSpaces.map(() => '?').join(', ');
    const rawQuery = options?.query?.trim();

    if (rawQuery) {
      const ftsQuery = buildFts5Query(rawQuery);
      if (!ftsQuery) {
        return [];
      }

      const rows = this.db.all<VaultDocumentRow>(
        `SELECT d.*, snippet(vault_fts, 2, '[', ']', '...', 12) AS snippet
         FROM vault_fts
         JOIN vault_documents d ON d.id = vault_fts.doc_id
         WHERE d.space_id IN (${placeholders})
           AND vault_fts MATCH ?
         ORDER BY bm25(vault_fts), d.created_at DESC`,
        [...effectiveSpaces, ftsQuery]
      );
      return rows.map((row) => this.mapRow(row));
    }

    const rows = this.db.all<VaultDocumentRow>(
      `SELECT * FROM vault_documents
       WHERE space_id IN (${placeholders})
       ORDER BY created_at DESC`,
      effectiveSpaces
    );
    return rows.map((row) => this.mapRow(row));
  }

  downloadDocument(
    member: FamilyMember,
    docId: string,
    bot?: BotManifest
  ): { document: VaultDocument; content: Buffer } {
    const row = this.db.get<VaultDocumentRow>('SELECT * FROM vault_documents WHERE id = ?', [
      docId,
    ]);
    if (!row) {
      throw new NotFoundError(`Vault document "${docId}" not found.`);
    }

    const allowedSpaces = bot
      ? computeEffectiveSpaces({ member, bot, activeSpace: row.space_id })
      : resolveMemberPermittedSpaces(member);

    if (!allowedSpaces.includes(row.space_id)) {
      const reason = `Cross-space vault download blocked for member "${member.id}" (${member.role}) on "${row.space_id}".`;
      this.repository.recordAudit({
        actorMemberId: member.id,
        botId: bot?.id ?? null,
        spaceId: row.space_id,
        action: 'vault:download',
        outcome: 'denied',
        riskTier: 2,
        reason,
        metadata: { documentId: docId },
      });
      throw new AccessDeniedError(reason, {
        actorMemberId: member.id,
        botId: bot?.id,
        spaceId: row.space_id,
      });
    }

    const absPath = path.join(this.dataDir, row.encrypted_rel_path);
    if (!fs.existsSync(absPath)) {
      throw new NotFoundError(`Encrypted blob for vault document "${docId}" is missing on disk.`);
    }

    const encrypted = fs.readFileSync(absPath);
    const plaintext = this.decryptBuffer(encrypted);

    this.repository.recordAudit({
      actorMemberId: member.id,
      botId: bot?.id ?? null,
      spaceId: row.space_id,
      action: 'vault:download',
      outcome: 'allowed',
      riskTier: 0,
      reason: `Decrypted "${row.filename}" from space "${row.space_id}".`,
      metadata: { documentId: docId },
    });

    return {
      document: this.mapRow(row),
      content: plaintext,
    };
  }

  deleteDocument(member: FamilyMember, docId: string): boolean {
    const row = this.db.get<VaultDocumentRow>('SELECT * FROM vault_documents WHERE id = ?', [
      docId,
    ]);
    if (!row) {
      throw new NotFoundError(`Vault document "${docId}" not found.`);
    }

    let allowed = false;
    if (member.role === 'kiosk') {
      allowed = false;
    } else if (row.space_id === 'family:parents') {
      allowed = member.role === 'parent';
    } else if (row.space_id.startsWith('member:') && row.space_id.endsWith(':private')) {
      const ownerId = row.space_id.slice('member:'.length, -':private'.length);
      const owner = this.repository.getMember(ownerId);
      allowed =
        member.id === ownerId ||
        (member.role === 'parent' && Boolean(owner && owner.role !== 'parent'));
    } else {
      const permitted = resolveMemberPermittedSpaces(member);
      allowed =
        permitted.includes(row.space_id) &&
        (member.role === 'parent' || row.uploaded_by === member.id);
    }

    if (!allowed) {
      const reason = `Delete blocked for member "${member.id}" (${member.role}) on vault document "${docId}" in "${row.space_id}".`;
      this.repository.recordAudit({
        actorMemberId: member.id,
        spaceId: row.space_id,
        action: 'vault:delete',
        outcome: 'denied',
        riskTier: 2,
        reason,
        metadata: { documentId: docId },
      });
      throw new AccessDeniedError(reason, {
        actorMemberId: member.id,
        spaceId: row.space_id,
      });
    }

    this.db.run('DELETE FROM vault_fts WHERE doc_id = ?', [docId]);
    this.db.run('DELETE FROM vault_documents WHERE id = ? AND space_id = ?', [
      docId,
      row.space_id,
    ]);

    const refRow = this.db.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM vault_documents WHERE sha256 = ?',
      [row.sha256]
    );
    if (!refRow || Number(refRow.cnt) === 0) {
      const absPath = path.join(this.dataDir, row.encrypted_rel_path);
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
      }
    }

    this.repository.recordAudit({
      actorMemberId: member.id,
      spaceId: row.space_id,
      action: 'vault:delete',
      outcome: 'allowed',
      riskTier: 2,
      reason: `Deleted vault document "${row.filename}" from "${row.space_id}".`,
      metadata: { documentId: docId },
    });

    this.eventSink?.emitSpaceEvent({
      type: 'vault.updated',
      spaceId: row.space_id,
      payload: { action: 'deleted', documentId: docId },
    });

    return true;
  }

  private encryptBuffer(plaintext: Buffer): Buffer {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([VAULT_FILE_MAGIC, iv, authTag, ciphertext]);
  }

  private decryptBuffer(payload: Buffer): Buffer {
    const minLen = VAULT_FILE_MAGIC.length + 12 + 16;
    if (
      payload.length < minLen ||
      !payload.subarray(0, VAULT_FILE_MAGIC.length).equals(VAULT_FILE_MAGIC)
    ) {
      throw new Error('Corrupted or unsupported encrypted vault blob format.');
    }

    const ivStart = VAULT_FILE_MAGIC.length;
    const tagStart = ivStart + 12;
    const dataStart = tagStart + 16;

    const iv = payload.subarray(ivStart, tagStart);
    const authTag = payload.subarray(tagStart, dataStart);
    const ciphertext = payload.subarray(dataStart);

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  private mapRow(row: VaultDocumentRow): VaultDocument {
    return {
      id: row.id,
      spaceId: row.space_id,
      uploadedBy: row.uploaded_by,
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      encryptedRelPath: row.encrypted_rel_path,
      extractedText: row.extracted_text,
      tags: JSON.parse(row.tags_json) as string[],
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      ...(row.snippet ? { snippet: row.snippet } : {}),
      createdAt: row.created_at,
    };
  }
}
