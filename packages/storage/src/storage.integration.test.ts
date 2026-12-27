import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DagValidationError, StateTransitionError } from '@triad/core';
import { MIGRATIONS } from './migrations.js';
import { SqliteConnection } from './driver.js';
import { SqliteTriadRepository } from './repository.js';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('SqliteTriadRepository integration', () => {
  let tempDir: string;
  let dbPath: string;
  let repo: SqliteTriadRepository;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'triad-storage-'));
    dbPath = join(tempDir, 'triad.db');
    repo = new SqliteTriadRepository(dbPath);
  });

  afterEach(() => {
    repo.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('enables WAL mode and foreign keys and migrates all tables idempotently', () => {
    const journalMode = repo.conn.pragma('journal_mode');
    const fk = repo.conn.pragma('foreign_keys');
    expect(String(journalMode).toLowerCase()).toBe('wal');
    expect(Number(fk)).toBe(1);

    // Re-opening applies migrations idempotently
    repo.close();
    repo = new SqliteTriadRepository(dbPath);
    const tables = repo.conn.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table'",
    );
    const names = new Set(tables.map((t) => t.name));
    for (const expected of [
      'projects',
      'missions',
      'plans',
      'tasks',
      'task_dependencies',
      'task_attempts',
      'events',
      'context_records',
      'decisions',
      'artifacts',
      'approvals',
      'merge_attempts',
      'agent_capabilities',
      'context_records_fts',
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });

  it('records transactional state transitions with monotonic event sequences', () => {
    const proj = repo.upsertProject({
      id: 'proj-1',
      name: 'Demo',
      repoPath: 'X:/demo',
      defaultBranch: 'main',
    });
    const mission = repo.createMission({
      id: 'mis-1',
      projectId: proj.id,
      prompt: 'Build API',
    });
    expect(mission.status).toBe('draft');

    const r1 = repo.transitionMission(mission.id, 'planning', 'orchestrator');
    expect(r1.mission.status).toBe('planning');
    expect(r1.event.sequence).toBe(2);

    const r2 = repo.transitionMission(mission.id, 'awaiting_approval', 'planner');
    expect(r2.event.sequence).toBe(3);

    // Invalid jump fails and rolls back without emitting event
    expect(() => repo.transitionMission(mission.id, 'completed', 'user')).toThrow(
      StateTransitionError,
    );
    expect(repo.listEvents(mission.id)).toHaveLength(3);
  });

  it('recovers transaction depth after another connection holds the write lock', () => {
    const competing = new SqliteConnection(dbPath);
    repo.conn.exec('PRAGMA busy_timeout = 0');
    try {
      competing.exec('BEGIN IMMEDIATE');
      expect(() => repo.conn.transaction(() => undefined)).toThrow(/locked/i);
      competing.exec('ROLLBACK');
      expect(() =>
        repo.conn.transaction(() => {
          expect(() => competing.exec('BEGIN IMMEDIATE')).toThrow(/locked/i);
          throw new Error('roll back');
        }),
      ).toThrow('roll back');
      expect(repo.conn.transaction(() => 'ready')).toBe('ready');
    } finally {
      competing.close();
    }
  });

  it('rejects DAG cycles at write time and respects dependency + ownership leasing', () => {
    repo.upsertProject({ id: 'p1', name: 'Demo', repoPath: 'X:/demo', defaultBranch: 'main' });
    repo.createMission({ id: 'm1', projectId: 'p1', prompt: 'Demo' });

    repo.createTasksForMission('m1', [
      {
        id: 'T1',
        missionId: 'm1',
        title: 'Schema',
        objective: 'Create schema',
        acceptanceCriteria: ['passes'],
        fileOwnershipHints: ['src/schema.ts'],
        status: 'backlog',
        priority: 10,
        providerPreference: 'codex',
        dependencies: [],
      },
      {
        id: 'T2',
        missionId: 'm1',
        title: 'API',
        objective: 'Create API',
        acceptanceCriteria: ['passes'],
        fileOwnershipHints: ['src/api.ts'],
        status: 'backlog',
        priority: 5,
        providerPreference: 'claude',
        dependencies: ['T1'],
      },
      {
        id: 'T3',
        missionId: 'm1',
        title: 'UI',
        objective: 'Create UI',
        acceptanceCriteria: ['passes'],
        fileOwnershipHints: ['src/api.ts'], // Shares hint with T2
        status: 'backlog',
        priority: 4,
        providerPreference: 'gemini',
        dependencies: ['T1'],
      },
    ]);

    // Adding T1 -> T2 creates a cycle and is rejected
    expect(() => repo.addTaskDependency('T1', 'T2')).toThrow(DagValidationError);

    // Initially only T1 can be leased
    const leased1 = repo.leaseNextReadyTasks('m1', 3, 'scheduler');
    expect(leased1.map((t) => t.id)).toEqual(['T1']);

    // Complete T1 via valid path: leased -> running -> review -> integration -> done
    repo.transitionTask('T1', 'running', 'worker');
    repo.transitionTask('T1', 'review', 'worker');
    repo.transitionTask('T1', 'integration', 'reviewer');
    repo.transitionTask('T1', 'done', 'integrator');

    // T2 and T3 share ownership hint `src/api.ts`, so only T2 leases first
    const leased2 = repo.leaseNextReadyTasks('m1', 3, 'scheduler');
    expect(leased2.map((t) => t.id)).toEqual(['T2']);
  });

  it('enforces idempotency keys and crash recovery reconciliation across restarts', () => {
    repo.upsertProject({ id: 'p1', name: 'Demo', repoPath: 'X:/demo', defaultBranch: 'main' });
    repo.createMission({ id: 'm1', projectId: 'p1', prompt: 'Demo' });
    repo.createTasksForMission('m1', [
      {
        id: 'T1',
        missionId: 'm1',
        title: 'Task 1',
        objective: 'Do work',
        acceptanceCriteria: ['done'],
        fileOwnershipHints: [],
        status: 'ready',
        priority: 1,
        providerPreference: 'auto',
        dependencies: [],
      },
    ]);
    repo.transitionTask('T1', 'leased', 'scheduler');
    repo.transitionTask('T1', 'running', 'adapter');

    const a1 = repo.createTaskAttempt({
      id: 'att-1',
      taskId: 'T1',
      attemptNo: 1,
      adapter: 'mock',
      idempotencyKey: 'idem-T1-1',
      pid: 999999,
    });
    const a1Dup = repo.createTaskAttempt({
      id: 'att-1-dup',
      taskId: 'T1',
      attemptNo: 1,
      adapter: 'mock',
      idempotencyKey: 'idem-T1-1',
    });
    expect(a1Dup.id).toBe(a1.id);

    repo.updateTaskAttempt(a1.id, { status: 'starting', pid: 999999 });
    repo.updateTaskAttempt(a1.id, { status: 'running' });

    // Simulate process crash + app restart
    repo.close();
    repo = new SqliteTriadRepository(dbPath);

    const report = repo.reconcileInterruptedRuns(() => false);
    expect(report.reconciledAttempts).toBe(1);
    expect(report.blockedTasks).toEqual(['T1']);

    const attempts = repo.listTaskAttempts('T1');
    expect(attempts[0]?.status).toBe('unknown');
    expect(attempts[0]?.errorClass).toBe('unknown_process_state');
    expect(repo.getTask('T1')?.status).toBe('blocked');
  });

  it('versions context records without mutating prior content, searches via FTS5, and performs online backup', async () => {
    repo.upsertProject({ id: 'p1', name: 'Demo', repoPath: 'X:/demo', defaultBranch: 'main' });
    repo.createMission({ id: 'm1', projectId: 'p1', prompt: 'Demo' });

    const r1 = repo.createContextRecord({
      id: 'ctx-1',
      projectId: 'p1',
      missionId: 'm1',
      taskId: null,
      kind: 'contract',
      title: 'API Contract v1',
      bodyOrPath: 'GET /tasks returns JSON array',
      sha256: sha256('GET /tasks returns JSON array'),
      sourceEventId: null,
      sourceCommit: null,
      revision: 1,
      verificationStatus: 'verified',
      confidence: 1,
    });

    const r2 = repo.createContextRecord({
      id: 'ctx-2',
      projectId: 'p1',
      missionId: 'm1',
      taskId: null,
      kind: 'contract',
      title: 'API Contract v2',
      bodyOrPath: 'GET /tasks returns paginated envelope with cursor',
      sha256: sha256('GET /tasks returns paginated envelope with cursor'),
      sourceEventId: null,
      sourceCommit: null,
      revision: 2,
      verificationStatus: 'verified',
      confidence: 1,
      supersedesId: r1.id,
    });

    const active = repo.listContextRecords('m1', 'contract', false);
    expect(active.map((c) => c.id)).toEqual([r2.id]);

    const hits = repo.searchContextRecords('p1', 'paginated cursor');
    expect(hits.map((h) => h.id)).toEqual([r2.id]);

    // Online backup while open
    const backupPath = join(tempDir, 'backup.db');
    await repo.backupTo(backupPath);
    const restored = new SqliteTriadRepository(backupPath);
    expect(restored.listContextRecords('m1', 'contract', false).map((c) => c.id)).toEqual([r2.id]);
    restored.close();
  });

  it('upgrades a v1 database with existing context records and backfills the FTS index', () => {
    repo.upsertProject({ id: 'p1', name: 'Demo', repoPath: 'X:/demo', defaultBranch: 'main' });
    repo.createMission({ id: 'm1', projectId: 'p1', prompt: 'Demo' });
    repo.createContextRecord({
      id: 'ctx-legacy',
      projectId: 'p1',
      missionId: 'm1',
      taskId: null,
      kind: 'decision',
      title: 'Legacy storage decision',
      bodyOrPath: 'Persist ledger in sqlite with write ahead logging',
      sha256: sha256('legacy'),
      sourceEventId: null,
      sourceCommit: null,
      revision: 1,
      verificationStatus: 'verified',
      confidence: 1,
    });

    // Reduce the database to the v1 schema and migration ledger.
    repo.conn.exec(`
      DROP TRIGGER IF EXISTS trg_context_records_ai;
      DROP TRIGGER IF EXISTS trg_context_records_ad;
      DROP TRIGGER IF EXISTS trg_context_records_au;
      DROP TABLE IF EXISTS context_records_fts;
      ALTER TABLE missions DROP COLUMN providers_json;
      DELETE FROM __triad_migrations WHERE version >= 2;
    `);
    repo.close();

    repo = new SqliteTriadRepository(dbPath);
    const versions = repo.conn
      .all<{ version: number }>('SELECT version FROM __triad_migrations ORDER BY version')
      .map((r) => Number(r.version));
    expect(versions).toEqual(MIGRATIONS.map((m) => m.version));
    expect(repo.getMission('m1')?.prompt).toBe('Demo');
    expect(repo.searchContextRecords('p1', 'write ahead').map((r) => r.id)).toEqual(['ctx-legacy']);
  });

  it('restores a backup over lost live data and continues the ledger consistently', async () => {
    repo.upsertProject({ id: 'p1', name: 'Demo', repoPath: 'X:/demo', defaultBranch: 'main' });
    repo.createMission({ id: 'm1', projectId: 'p1', prompt: 'Restore drill' });
    repo.transitionMission('m1', 'planning', 'orchestrator');
    repo.createDecision({
      id: 'd1',
      missionId: 'm1',
      key: 'db',
      question: 'Which database?',
      choice: 'sqlite',
      rationale: 'Local-first',
      approver: 'user',
      revision: 1,
    });
    const backupPath = join(tempDir, 'drill-backup.db');
    await repo.backupTo(backupPath);
    const sequenceAtBackup = repo.listEvents('m1').at(-1)?.sequence ?? 0;

    // Writes after the backup are expected to be lost by the restore.
    repo.appendEvent('m1', 'agent.output', 'mock', { text: 'after backup' });
    repo.close();

    // Simulate losing the live database, then restore the backup into its place.
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
    copyFileSync(backupPath, dbPath);

    repo = new SqliteTriadRepository(dbPath);
    expect(repo.conn.pragma('integrity_check')).toBe('ok');
    expect(repo.getMission('m1')?.status).toBe('planning');
    expect(repo.listDecisions('m1').map((d) => d.choice)).toEqual(['sqlite']);
    expect(repo.listEvents('m1').at(-1)?.sequence).toBe(sequenceAtBackup);

    const next = repo.transitionMission('m1', 'awaiting_approval', 'planner');
    expect(next.event.sequence).toBe(sequenceAtBackup + 1);
  });

  it('keeps capability reports only for configured providers', () => {
    const report = (provider: string) => ({
      provider,
      kind: 'cli' as const,
      status: 'available' as const,
      binaryPath: null,
      cliVersion: null,
      model: null,
      models: [],
      supportsHeadless: true,
      supportsJsonStream: true,
      supportsResume: false,
      supportsWorkdirFlag: false,
      detectedFlags: [],
      message: '',
      checkedAt: new Date().toISOString(),
    });
    for (const id of ['codex', 'ollama', 'old-provider']) repo.saveCapability(report(id));
    expect(repo.pruneCapabilities(['codex', 'ollama'])).toBe(1);
    expect(
      repo
        .listCapabilities()
        .map((c) => c.provider)
        .sort(),
    ).toEqual(['codex', 'ollama']);

    // Rows written before capability reports had kind/model/models still parse.
    repo.conn.run(
      "UPDATE agent_capabilities SET feature_json = json_remove(feature_json, '$.kind', '$.model', '$.models') WHERE provider = 'codex'",
    );
    const legacy = repo.listCapabilities().find((c) => c.provider === 'codex');
    expect(legacy).toMatchObject({ kind: 'cli', model: null, models: [] });
  });

  it('prunes old ephemeral stream logs while preserving audit decisions and status events', () => {
    repo.upsertProject({ id: 'p1', name: 'Demo', repoPath: 'X:/demo', defaultBranch: 'main' });
    repo.createMission({ id: 'm1', projectId: 'p1', prompt: 'Demo' });
    const eph = repo.appendEvent('m1', 'agent.output', 'codex', { text: 'verbose output' });
    const audit = repo.appendEvent('m1', 'decision.recorded', 'user', {
      key: 'db',
      choice: 'sqlite',
    });

    // Backdate both events by 10 days
    const oldDate = new Date(Date.now() - 10 * 86_400_000).toISOString();
    repo.conn.run('UPDATE events SET created_at = ? WHERE id IN (?, ?)', oldDate, eph.id, audit.id);

    const pruned = repo.pruneEphemeralEvents(7);
    expect(pruned).toBe(1);

    const remainingIds = new Set(repo.listEvents('m1').map((e) => e.id));
    expect(remainingIds.has(eph.id)).toBe(false);
    expect(remainingIds.has(audit.id)).toBe(true);
  });

  it('purges FTS5 entries on deleteProjectData and normalizes overlapping ownership hints', () => {
    repo.upsertProject({ id: 'p-fts', name: 'FTS', repoPath: 'X:/fts', defaultBranch: 'main' });
    repo.createMission({ id: 'm-fts', projectId: 'p-fts', prompt: 'Demo' });
    repo.createContextRecord({
      id: 'ctx-fts',
      projectId: 'p-fts',
      missionId: 'm-fts',
      taskId: null,
      kind: 'note',
      title: 'UniqueSecretToken',
      bodyOrPath: 'confidential phrase café',
      sha256: 'c'.repeat(64),
      sourceEventId: null,
      sourceCommit: null,
      revision: 1,
      verificationStatus: 'verified',
      confidence: 1,
    });
    expect(repo.searchContextRecords('p-fts', 'café', Number.NaN)).toHaveLength(1);
    expect(repo.deleteProjectData('p-fts')).toBe(true);
    const ftsLeft = repo.conn.get<{ c: number }>(
      'SELECT COUNT(*) as c FROM context_records_fts WHERE project_id = ?',
      'p-fts',
    );
    expect(ftsLeft?.c).toBe(0);

    repo.upsertProject({ id: 'p-ov', name: 'OV', repoPath: 'X:/ov', defaultBranch: 'main' });
    repo.createMission({ id: 'm-ov', projectId: 'p-ov', prompt: 'Demo' });
    repo.createTasksForMission('m-ov', [
      {
        id: 't-a',
        missionId: 'm-ov',
        title: 'A',
        objective: 'A',
        acceptanceCriteria: ['ok'],
        fileOwnershipHints: ['src/api'],
        status: 'ready',
        priority: 10,
        providerPreference: 'auto',
        dependencies: [],
      },
      {
        id: 't-b',
        missionId: 'm-ov',
        title: 'B',
        objective: 'B',
        acceptanceCriteria: ['ok'],
        fileOwnershipHints: ['./SRC\\./api//users.ts'],
        status: 'ready',
        priority: 9,
        providerPreference: 'auto',
        dependencies: [],
      },
      {
        id: 't-c',
        missionId: 'm-ov',
        title: 'C',
        objective: 'C',
        acceptanceCriteria: ['ok'],
        fileOwnershipHints: ['docs/readme.md'],
        status: 'ready',
        priority: 8,
        providerPreference: 'auto',
        dependencies: [],
      },
    ]);
    const leased = repo.leaseNextReadyTasks('m-ov', 3, 'scheduler', true);
    expect(leased.map((t) => t.id)).toEqual(['t-a', 't-c']);
  });
});
