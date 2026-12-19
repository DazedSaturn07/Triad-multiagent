import type { SqliteConnection } from './driver.js';

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema_13_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        approved_plan_revision INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_missions_project_id ON missions(project_id);

      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        markdown TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        critiques_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(mission_id, revision)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        file_ownership_hints_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        provider_preference TEXT NOT NULL DEFAULT 'auto',
        branch TEXT,
        worktree_path TEXT,
        base_sha TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_mission_status ON tasks(mission_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, depends_on_task_id),
        CHECK (task_id != depends_on_task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_deps_depends_on ON task_dependencies(depends_on_task_id);

      CREATE TABLE IF NOT EXISTS task_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_no INTEGER NOT NULL,
        adapter TEXT NOT NULL,
        provider_session_id TEXT,
        pid INTEGER,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        error_class TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        UNIQUE(task_id, attempt_no)
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_status ON task_attempts(status);

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(mission_id, sequence)
      );

      CREATE TABLE IF NOT EXISTS context_records (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        mission_id TEXT REFERENCES missions(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body_or_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        source_event_id TEXT,
        source_commit TEXT,
        revision INTEGER NOT NULL,
        verification_status TEXT NOT NULL,
        confidence REAL,
        created_at TEXT NOT NULL,
        superseded_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_context_scope_rev ON context_records(project_id, mission_id, kind, revision);
      CREATE INDEX IF NOT EXISTS idx_context_status ON context_records(verification_status);

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        question TEXT NOT NULL,
        choice TEXT NOT NULL,
        rationale TEXT NOT NULL,
        approver TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(mission_id, key, revision)
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        source_commit TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        resolved_at TEXT,
        actor TEXT,
        evidence_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_mission_status ON approvals(mission_id, status);

      CREATE TABLE IF NOT EXISTS merge_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        integration_sha_before TEXT NOT NULL,
        task_sha TEXT NOT NULL,
        status TEXT NOT NULL,
        conflict_files_json TEXT NOT NULL DEFAULT '[]',
        test_result_json TEXT,
        integration_sha_after TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_merge_attempts_task_id ON merge_attempts(task_id);

      CREATE TABLE IF NOT EXISTS agent_capabilities (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL UNIQUE,
        binary_path TEXT,
        cli_version TEXT,
        feature_json TEXT NOT NULL,
        checked_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'context_records_fts5',
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS context_records_fts USING fts5(
        record_id UNINDEXED,
        project_id UNINDEXED,
        title,
        body_or_path,
        tokenize = 'porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS trg_context_records_ai AFTER INSERT ON context_records BEGIN
        INSERT INTO context_records_fts(record_id, project_id, title, body_or_path)
        VALUES (new.id, new.project_id, new.title, new.body_or_path);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_context_records_ad AFTER DELETE ON context_records BEGIN
        DELETE FROM context_records_fts WHERE record_id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_context_records_au AFTER UPDATE OF title, body_or_path ON context_records BEGIN
        DELETE FROM context_records_fts WHERE record_id = old.id;
        INSERT INTO context_records_fts(record_id, project_id, title, body_or_path)
        VALUES (new.id, new.project_id, new.title, new.body_or_path);
      END;
    `,
  },
  {
    // v2 created the FTS index without indexing rows that already existed in v1 databases.
    // Rebuild from the source table so upgraded databases search all records.
    version: 3,
    name: 'context_records_fts_rebuild',
    sql: `
      DELETE FROM context_records_fts;
      INSERT INTO context_records_fts(record_id, project_id, title, body_or_path)
      SELECT id, project_id, title, body_or_path FROM context_records;
    `,
  },
  {
    version: 4,
    name: 'mission_provider_assignments',
    sql: 'ALTER TABLE missions ADD COLUMN providers_json TEXT;',
  },
  {
    version: 5,
    name: 'event_query_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_events_created_type ON events(created_at, type);
      CREATE INDEX IF NOT EXISTS idx_events_mission_type ON events(mission_id, type);
    `,
  },
];

export function runMigrations(conn: SqliteConnection): void {
  conn.exec('PRAGMA journal_mode = WAL;');
  conn.exec('PRAGMA foreign_keys = ON;');
  conn.exec('PRAGMA busy_timeout = 5000;');

  conn.exec(`
    CREATE TABLE IF NOT EXISTS __triad_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  for (const migration of MIGRATIONS) {
    conn.transaction(() => {
      // Re-check inside BEGIN IMMEDIATE so concurrent startups cannot apply the same migration twice.
      const existing = conn.get<{ version: number }>(
        'SELECT version FROM __triad_migrations WHERE version = ?',
        migration.version,
      );
      if (existing) return;
      conn.exec(migration.sql);
      conn.run(
        'INSERT INTO __triad_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    });
  }
}
