import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveMemberPermittedSpaces,
  type FamilyMember,
  type SpaceId,
  type VaultDocument,
} from '@family-os/shared';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { EncryptedVault } from './encrypted-vault.js';

export interface FolderWatcherConfig {
  watchDir: string;
  targetSpaceId: SpaceId;
  enabled: boolean;
}

export interface FolderWatcherStatus {
  watchDir: string | null;
  targetSpaceId: SpaceId;
  enabled: boolean;
  running: boolean;
  lastScanAt: string | null;
  ingestedCount: number;
}

export interface FolderScanResult {
  scanned: number;
  ingested: number;
  skipped: number;
  documents: VaultDocument[];
}

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function inferMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/**
 * Safe local folder watcher with SHA-256 deduplication and poll-on-demand scanning.
 * Parents-only configuration and execution.
 */
export class LocalFolderWatcher {
  private watchDir: string | null = null;
  private targetSpaceId: SpaceId = 'family:parents';
  private enabled = false;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastScanAt: string | null = null;
  private ingestedCount = 0;

  constructor(
    private readonly vault: EncryptedVault,
    private readonly repository: PolicyRepository
  ) {}

  getStatus(): FolderWatcherStatus {
    return {
      watchDir: this.watchDir,
      targetSpaceId: this.targetSpaceId,
      enabled: this.enabled,
      running: Boolean(this.watcher),
      lastScanAt: this.lastScanAt,
      ingestedCount: this.ingestedCount,
    };
  }

  configure(member: FamilyMember, config: FolderWatcherConfig): FolderWatcherStatus {
    this.requireParent(member, 'folder_watcher:configure');

    const permitted = resolveMemberPermittedSpaces(member);
    if (!permitted.includes(config.targetSpaceId)) {
      throw new AccessDeniedError(
        `Member "${member.id}" cannot target watch folder to space "${config.targetSpaceId}".`,
        { actorMemberId: member.id, spaceId: config.targetSpaceId }
      );
    }

    this.watchDir = config.watchDir.trim() ? path.resolve(config.watchDir.trim()) : null;
    this.targetSpaceId = config.targetSpaceId;
    this.enabled = Boolean(config.enabled && this.watchDir);

    if (!this.enabled) {
      this.stop();
    } else {
      this.start(member);
    }

    return this.getStatus();
  }

  start(actorMember: FamilyMember): void {
    this.requireParent(actorMember, 'folder_watcher:start');
    this.stop();

    if (!this.enabled || !this.watchDir || !fs.existsSync(this.watchDir)) {
      return;
    }

    try {
      this.watcher = fs.watch(this.watchDir, () => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          void this.scanNow(actorMember).catch(() => {
            // Ignore transient FS lock errors during background watch
          });
        }, 150);
        this.debounceTimer.unref?.();
      });
      this.watcher.on('error', () => {
        this.stop();
      });
    } catch {
      this.stop();
    }
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  async scanNow(member: FamilyMember): Promise<FolderScanResult> {
    this.requireParent(member, 'folder_watcher:scan');

    if (!this.watchDir || !fs.existsSync(this.watchDir)) {
      this.lastScanAt = new Date().toISOString();
      return { scanned: 0, ingested: 0, skipped: 0, documents: [] };
    }

    const entries = fs.readdirSync(this.watchDir, { withFileTypes: true });
    let scanned = 0;
    let ingested = 0;
    let skipped = 0;
    const documents: VaultDocument[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.')) continue;

      const fullPath = path.join(this.watchDir, entry.name);
      const content = fs.readFileSync(fullPath);
      scanned += 1;

      const sha256 = crypto.createHash('sha256').update(content).digest('hex');
      if (this.vault.hasSha256InSpace(this.targetSpaceId, sha256)) {
        skipped += 1;
        continue;
      }

      const doc = await this.vault.uploadDocument(member, {
        filename: entry.name,
        mimeType: inferMimeType(entry.name),
        spaceId: this.targetSpaceId,
        content,
        tags: ['local-inbox', 'watched-folder'],
        metadata: { ingestedFrom: fullPath },
      });
      documents.push(doc);
      ingested += 1;
      this.ingestedCount += 1;
    }

    this.lastScanAt = new Date().toISOString();
    return { scanned, ingested, skipped, documents };
  }

  private requireParent(member: FamilyMember, action: string): void {
    if (member.role !== 'parent') {
      this.repository.recordAudit({
        actorMemberId: member.id,
        action,
        outcome: 'denied',
        riskTier: 2,
        reason: `Folder watcher action "${action}" is restricted to parents.`,
      });
      throw new AccessDeniedError(
        `Folder watcher action "${action}" is restricted to parents.`,
        { actorMemberId: member.id }
      );
    }
  }
}
