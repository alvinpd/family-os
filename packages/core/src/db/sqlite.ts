import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync, type SQLInputValue } from 'node:sqlite';

export interface SqliteAdapter {
  readonly dbPath: string;
  readonly journalMode: string;
  exec(sql: string): void;
  all<T = Record<string, unknown>>(sql: string, params?: SQLInputValue[]): T[];
  get<T = Record<string, unknown>>(sql: string, params?: SQLInputValue[]): T | undefined;
  run(sql: string, params?: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  backupTo(destinationPath: string): Promise<number>;
  reopen(): void;
  close(): void;
}

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_household_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        avatar_color TEXT NOT NULL DEFAULT '#6366f1',
        allowed_spaces_json TEXT NOT NULL,
        requires_pin INTEGER NOT NULL DEFAULT 0,
        is_supervised INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS spaces (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner_member_id TEXT,
        allowed_roles_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        created_by_member_id TEXT NOT NULL,
        assigned_member_id TEXT,
        priority TEXT NOT NULL DEFAULT 'normal',
        needs_you_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_items_space_status ON items(space_id, status);

      CREATE TABLE IF NOT EXISTS item_comments (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        author_type TEXT NOT NULL,
        author_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_item_comments_item_space ON item_comments(item_id, space_id);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_space_bot ON messages(space_id, bot_id, created_at);

      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        created_by_member_id TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_space_bot ON memory_entries(space_id, bot_id);

      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        actor_member_id TEXT NOT NULL,
        bot_id TEXT,
        space_id TEXT,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        risk_tier INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC);

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        job_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        run_at TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_status_run_at ON jobs(status, run_at);
    `,
  },
  {
    version: 2,
    name: 'phase2_llm_usage_pairing_undo',
    sql: `
      CREATE TABLE IF NOT EXISTS usage_log (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_usage_bot_ts ON usage_log(bot_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS pairing_invites (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        code_hint TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_label TEXT NOT NULL,
        created_by_member_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (member_id) REFERENCES members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_pairing_invites_expires ON pairing_invites(expires_at);

      CREATE TABLE IF NOT EXISTS paired_devices (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        device_label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_by_member_id TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (member_id) REFERENCES members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_paired_devices_member ON paired_devices(member_id);

      CREATE TABLE IF NOT EXISTS audit_undos (
        audit_id TEXT PRIMARY KEY,
        undone_by_member_id TEXT NOT NULL,
        undone_at TEXT NOT NULL,
        FOREIGN KEY (audit_id) REFERENCES audit_log(id)
      );

      CREATE TABLE IF NOT EXISTS hub_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: 'phase3_automations_vault_orchestration',
    sql: `
      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        created_by_member_id TEXT NOT NULL,
        name TEXT NOT NULL,
        trigger_event TEXT,
        cron_expr TEXT,
        deadline_at TEXT,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        once INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_automations_space_enabled ON automations(space_id, enabled);
      CREATE INDEX IF NOT EXISTS idx_automations_kind_event ON automations(kind, trigger_event, enabled);

      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        triggered_by TEXT NOT NULL,
        event_name TEXT,
        status TEXT NOT NULL,
        output TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        started_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (automation_id) REFERENCES automations(id) ON DELETE CASCADE,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_automation_runs_auto_ts ON automation_runs(automation_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS suggestions (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        rationale TEXT NOT NULL DEFAULT '',
        priority TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'open',
        promoted_item_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_suggestions_space_status ON suggestions(space_id, status);

      CREATE TABLE IF NOT EXISTS vault_documents (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        uploaded_by TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL,
        encrypted_rel_path TEXT NOT NULL,
        extracted_text TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_vault_space_created ON vault_documents(space_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_space_sha256 ON vault_documents(space_id, sha256);

      CREATE VIRTUAL TABLE IF NOT EXISTS vault_fts USING fts5(
        doc_id UNINDEXED,
        filename,
        extracted_text,
        tags
      );

      CREATE TABLE IF NOT EXISTS inter_bot_messages (
        id TEXT PRIMARY KEY,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        on_behalf_of_member_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'handoff',
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        item_id TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        response_body TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_inter_bot_space_ts ON inter_bot_messages(space_id, created_at DESC);
    `,
  },
  {
    version: 4,
    name: 'phase4_security_supervision_kiosk_chores',
    sql: `
      CREATE TABLE IF NOT EXISTS member_pins (
        member_id TEXT PRIMARY KEY,
        pin_hash TEXT NOT NULL,
        pin_salt TEXT NOT NULL,
        scrypt_n INTEGER NOT NULL DEFAULT 16384,
        scrypt_r INTEGER NOT NULL DEFAULT 8,
        scrypt_p INTEGER NOT NULL DEFAULT 1,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT,
        lockout_count INTEGER NOT NULL DEFAULT 0,
        last_verified_at TEXT,
        updated_by_member_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS host_sessions (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        idle_timeout_ms INTEGER NOT NULL,
        unlocked_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        pin_verified_at TEXT NOT NULL,
        revoked_at TEXT,
        kind TEXT NOT NULL DEFAULT 'host',
        FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_host_sessions_member ON host_sessions(member_id, revoked_at);

      CREATE TABLE IF NOT EXISTS child_limits (
        member_id TEXT PRIMARY KEY,
        allowed_bots_json TEXT,
        quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_hours_start TEXT NOT NULL DEFAULT '21:00',
        quiet_hours_end TEXT NOT NULL DEFAULT '07:00',
        daily_message_cap INTEGER,
        tutor_hint_mode INTEGER NOT NULL DEFAULT 1,
        updated_by_member_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS chores (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL DEFAULT 'family:shared',
        title TEXT NOT NULL,
        assigned_member_id TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        completed_at TEXT,
        completed_by_member_id TEXT,
        due_date TEXT,
        points INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id),
        FOREIGN KEY (assigned_member_id) REFERENCES members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_chores_space_member ON chores(space_id, assigned_member_id);
    `,
  },
  {
    version: 5,
    name: 'phase5_household_artifacts',
    sql: `
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        owner_bot_id TEXT NOT NULL,
        content_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        updated_by_member_id TEXT NOT NULL,
        updated_by_bot_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_space_kind ON artifacts(space_id, kind);
      CREATE INDEX IF NOT EXISTS idx_artifacts_updated ON artifacts(updated_at DESC);
    `,
  },
  {
    version: 6,
    name: 'phase6_shared_family_calendar',
    sql: `
      CREATE TABLE IF NOT EXISTS calendar_events (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        location TEXT,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        all_day INTEGER NOT NULL DEFAULT 0,
        member_ids_json TEXT NOT NULL DEFAULT '[]',
        category TEXT NOT NULL DEFAULT 'family',
        source TEXT NOT NULL DEFAULT 'local',
        attenuated INTEGER NOT NULL DEFAULT 0,
        created_by_member_id TEXT NOT NULL,
        created_by_bot_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (space_id) REFERENCES spaces(id)
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_events_space ON calendar_events(space_id);
      CREATE INDEX IF NOT EXISTS idx_calendar_events_start ON calendar_events(start_at);
      CREATE INDEX IF NOT EXISTS idx_calendar_events_end ON calendar_events(end_at);
      CREATE INDEX IF NOT EXISTS idx_calendar_events_space_start ON calendar_events(space_id, start_at);
    `,
  },
];

/**
 * Node built-in `node:sqlite` (DatabaseSync) adapter with WAL mode and schema migrations.
 * Runs natively on Node >= 22.14 and Electron without native C++ / node-gyp compilation.
 */
export class HouseholdDatabase implements SqliteAdapter {
  public readonly dbPath: string;
  public journalMode: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');

    const modeRow = this.db.prepare('PRAGMA journal_mode = WAL;').get() as
      | { journal_mode?: string }
      | undefined;
    this.journalMode = modeRow?.journal_mode ?? 'unknown';

    this.runMigrations();
  }

  private runMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.db
      .prepare('SELECT version FROM schema_migrations')
      .all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((r) => r.version));

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) {
        continue;
      }

      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(migration.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  all<T = Record<string, unknown>>(sql: string, params: SQLInputValue[] = []): T[] {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as T[];
  }

  get<T = Record<string, unknown>>(sql: string, params: SQLInputValue[] = []): T | undefined {
    const stmt = this.db.prepare(sql);
    return stmt.get(...params) as T | undefined;
  }

  run(
    sql: string,
    params: SQLInputValue[] = []
  ): { changes: number | bigint; lastInsertRowid: number | bigint } {
    const stmt = this.db.prepare(sql);
    return stmt.run(...params);
  }

  async backupTo(destinationPath: string): Promise<number> {
    if (this.closed) {
      throw new Error('Cannot backup a closed HouseholdDatabase.');
    }
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    return backup(this.db, destinationPath);
  }

  reopen(): void {
    this.close();
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.closed = false;
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    const modeRow = this.db.prepare('PRAGMA journal_mode = WAL;').get() as
      | { journal_mode?: string }
      | undefined;
    this.journalMode = modeRow?.journal_mode ?? 'unknown';
    this.runMigrations();
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
