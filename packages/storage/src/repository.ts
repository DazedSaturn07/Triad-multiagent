import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  CapabilityReportSchema,
  sanitizeUnknownPayload,
  type ApprovalRecord,
  type ArtifactRecord,
  type CapabilityReport,
  type ContextRecordKind,
  type CritiqueReport,
  type DecisionRecord,
  type EventRecord,
  type FailureClass,
  type MergeAttemptRecord,
  type Mission,
  type MissionDetail,
  type MissionStatus,
  type PlanRecord,
  type PlanStatus,
  type Project,
  type RunStatus,
  type StoredContextRecord,
  type TaskAttemptRecord,
  type TaskRecord,
  type TaskStatus,
} from '@triad/contracts';
import {
  DagValidationError,
  assertMissionTransition,
  assertRunTransition,
  assertTaskTransition,
  validateTaskDag,
  wouldCreateCycle,
  type CreateApprovalInput,
  type CreateArtifactInput,
  type CreateAttemptInput,
  type CreateContextInput,
  type CreateDecisionInput,
  type CreateMergeAttemptInput,
  type CreateMissionInput,
  type CreateProjectInput,
  type CreateTaskInput,
  type ReconcileReport,
  type SavePlanInput,
  type TriadRepository,
} from '@triad/core';
import { SqliteConnection } from './driver.js';
import {
  mapApproval,
  mapArtifact,
  mapAttempt,
  mapContextRecord,
  mapDecision,
  mapEvent,
  mapMergeAttempt,
  mapMission,
  mapPlan,
  mapProject,
  mapTask,
  optNum,
  optStr,
  str,
  type SqlRow,
} from './mappers.js';
import { runMigrations } from './migrations.js';

type Row = SqlRow;

function nowIso(): string {
  return new Date().toISOString();
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export class SqliteTriadRepository implements TriadRepository {
  readonly conn: SqliteConnection;

  constructor(dbPath: string) {
    this.conn = new SqliteConnection(dbPath);
    runMigrations(this.conn);
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  upsertProject(input: CreateProjectInput): Project {
    const existing = this.getProjectByPath(input.repoPath);
    if (existing) {
      this.conn.run(
        'UPDATE projects SET name = ?, default_branch = ? WHERE id = ?',
        input.name,
        input.defaultBranch,
        existing.id,
      );
      return { ...existing, name: input.name, defaultBranch: input.defaultBranch };
    }
    const createdAt = nowIso();
    this.conn.run(
      'INSERT INTO projects (id, name, repo_path, default_branch, created_at) VALUES (?, ?, ?, ?, ?)',
      input.id,
      input.name,
      input.repoPath,
      input.defaultBranch,
      createdAt,
    );
    return { ...input, createdAt };
  }

  getProject(id: string): Project | null {
    const row = this.conn.get<Row>('SELECT * FROM projects WHERE id = ?', id);
    return row ? mapProject(row) : null;
  }

  getProjectByPath(repoPath: string): Project | null {
    const row = this.conn.get<Row>('SELECT * FROM projects WHERE repo_path = ?', repoPath);
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    return this.conn
      .all<Row>('SELECT * FROM projects ORDER BY created_at DESC')
      .map((r) => mapProject(r));
  }

  deleteProjectData(projectId: string): boolean {
    return this.conn.transaction(() => {
      // SQLite ON DELETE CASCADE does not fire AFTER DELETE triggers on context_records.
      this.conn.run('DELETE FROM context_records_fts WHERE project_id = ?', projectId);
      const res = this.conn.run('DELETE FROM projects WHERE id = ?', projectId);
      return res.changes > 0;
    });
  }

  // ── Missions ──────────────────────────────────────────────────────────────

  createMission(input: CreateMissionInput): Mission {
    const now = nowIso();
    return this.conn.transaction(() => {
      this.conn.run(
        'INSERT INTO missions (id, project_id, prompt, status, approved_plan_revision, created_at, updated_at, providers_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        input.id,
        input.projectId,
        input.prompt,
        'draft',
        0,
        now,
        now,
        input.providers ? JSON.stringify(input.providers) : null,
      );

      this.appendEventInternal(input.id, 'mission.created', 'user', {
        projectId: input.projectId,
      });

      return {
        id: input.id,
        projectId: input.projectId,
        prompt: input.prompt,
        ...(input.providers ? { providers: input.providers } : {}),
        status: 'draft' as const,
        approvedPlanRevision: 0,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  getMission(id: string): Mission | null {
    const row = this.conn.get<Row>('SELECT * FROM missions WHERE id = ?', id);
    return row ? mapMission(row) : null;
  }

  listMissions(projectId: string): Mission[] {
    return this.conn
      .all<Row>('SELECT * FROM missions WHERE project_id = ? ORDER BY created_at DESC', projectId)
      .map((r) => mapMission(r));
  }

  transitionMission(
    missionId: string,
    toStatus: MissionStatus,
    actor: string,
    payload: Record<string, unknown> = {},
    approvedPlanRevision?: number,
  ): { mission: Mission; event: EventRecord } {
    return this.conn.transaction(() => {
      const current = this.getMission(missionId);
      if (!current) {
        throw new Error(`Mission not found: ${missionId}`);
      }
      assertMissionTransition(current.status, toStatus);
      const updatedAt = nowIso();
      const nextRev = approvedPlanRevision ?? current.approvedPlanRevision;

      this.conn.run(
        'UPDATE missions SET status = ?, approved_plan_revision = ?, updated_at = ? WHERE id = ?',
        toStatus,
        nextRev,
        updatedAt,
        missionId,
      );

      const event = this.appendEventInternal(missionId, 'mission.status_changed', actor, {
        from: current.status,
        to: toStatus,
        approvedPlanRevision: nextRev,
        ...payload,
      });

      return {
        mission: {
          ...current,
          status: toStatus,
          approvedPlanRevision: nextRev,
          updatedAt,
        },
        event,
      };
    });
  }

  getMissionDetail(missionId: string, eventLimit = 200): MissionDetail | null {
    const mission = this.getMission(missionId);
    if (!mission) return null;

    const taskList = this.listTasks(missionId);
    const taskIds = taskList.map((t) => t.id);

    const mergeAttempts =
      taskIds.length > 0
        ? this.conn
            .all<Row>(
              `SELECT * FROM merge_attempts WHERE task_id IN (${placeholders(taskIds.length)}) ORDER BY created_at DESC`,
              ...taskIds,
            )
            .map((r) => mapMergeAttempt(r))
        : [];

    const artifacts =
      taskIds.length > 0
        ? this.conn
            .all<Row>(
              `SELECT * FROM artifacts WHERE task_id IN (${placeholders(taskIds.length)}) ORDER BY created_at DESC`,
              ...taskIds,
            )
            .map((r) => mapArtifact(r))
        : [];

    return {
      mission,
      plans: this.listPlans(missionId),
      tasks: taskList,
      attempts: this.listMissionAttempts(missionId),
      approvals: this.listApprovals(missionId),
      decisions: this.listDecisions(missionId),
      contextRecords: this.listContextRecords(missionId, undefined, true),
      artifacts,
      mergeAttempts,
      recentEvents: this.conn
        .all<Row>(
          'SELECT * FROM events WHERE mission_id = ? ORDER BY sequence DESC LIMIT ?',
          missionId,
          eventLimit,
        )
        .reverse()
        .map(mapEvent),
    };
  }

  // ── Plans ─────────────────────────────────────────────────────────────────

  savePlan(input: SavePlanInput): PlanRecord {
    const createdAt = nowIso();
    return this.conn.transaction(() => {
      this.conn.run(
        'INSERT INTO plans (id, mission_id, revision, markdown, plan_json, critiques_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        input.id,
        input.missionId,
        input.revision,
        input.markdown,
        JSON.stringify(input.planJson),
        JSON.stringify(input.critiques),
        input.status,
        createdAt,
      );

      this.appendEventInternal(input.missionId, 'plan.saved', 'planner', {
        planId: input.id,
        revision: input.revision,
        taskCount: input.planJson.tasks.length,
        status: input.status,
      });

      return { ...input, createdAt };
    });
  }

  updatePlanStatus(
    planId: string,
    status: PlanStatus,
    critiques?: CritiqueReport[],
    update?: Pick<PlanRecord, 'planJson' | 'markdown'>,
  ): PlanRecord {
    return this.conn.transaction(() => {
      const existing = this.conn.get<Row>('SELECT * FROM plans WHERE id = ?', planId);
      if (!existing) throw new Error(`Plan not found: ${planId}`);
      const currentStatus = str(existing.status);
      if (currentStatus === 'approved' && status !== 'approved' && status !== 'superseded') {
        throw new Error(`Cannot transition approved plan ${planId} to ${status}.`);
      }
      const nextCritiquesJson =
        critiques !== undefined ? JSON.stringify(critiques) : str(existing.critiques_json);

      const updated = {
        ...existing,
        status,
        critiques_json: nextCritiquesJson,
        plan_json: update ? JSON.stringify(update.planJson) : str(existing.plan_json),
        markdown: update?.markdown ?? str(existing.markdown),
      };
      this.conn.run(
        'UPDATE plans SET status = ?, critiques_json = ?, plan_json = ?, markdown = ? WHERE id = ?',
        status,
        nextCritiquesJson,
        updated.plan_json,
        updated.markdown,
        planId,
      );
      return mapPlan(updated);
    });
  }

  listPlans(missionId: string): PlanRecord[] {
    return this.conn
      .all<Row>('SELECT * FROM plans WHERE mission_id = ? ORDER BY revision DESC', missionId)
      .map((r) => mapPlan(r));
  }

  getPlan(missionId: string, revision: number): PlanRecord | null {
    const row = this.conn.get<Row>(
      'SELECT * FROM plans WHERE mission_id = ? AND revision = ?',
      missionId,
      revision,
    );
    return row ? mapPlan(row) : null;
  }

  // ── Tasks & DAG ───────────────────────────────────────────────────────────

  createTasksForMission(missionId: string, inputTasks: CreateTaskInput[]): TaskRecord[] {
    validateTaskDag(inputTasks.map((t) => ({ id: t.id, dependencies: t.dependencies })));

    return this.conn.transaction(() => {
      const now = nowIso();
      for (const t of inputTasks) {
        this.conn.run(
          `INSERT INTO tasks (
            id, mission_id, title, objective, acceptance_criteria_json, file_ownership_hints_json,
            status, priority, provider_preference, branch, worktree_path, base_sha, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
          t.id,
          missionId,
          t.title,
          t.objective,
          JSON.stringify(t.acceptanceCriteria),
          JSON.stringify(t.fileOwnershipHints),
          t.status,
          t.priority,
          t.providerPreference,
          now,
          now,
        );
      }

      for (const t of inputTasks) {
        for (const dep of t.dependencies) {
          this.conn.run(
            'INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)',
            t.id,
            dep,
          );
        }
      }

      this.appendEventInternal(missionId, 'tasks.created', 'orchestrator', {
        taskIds: inputTasks.map((t) => t.id),
      });

      return this.listTasks(missionId);
    });
  }

  addTaskDependency(taskId: string, dependsOnTaskId: string): void {
    this.conn.transaction(() => {
      const task = this.getTask(taskId);
      const depTask = this.getTask(dependsOnTaskId);
      if (!task || !depTask) {
        throw new DagValidationError(`Unknown task in dependency ${taskId} -> ${dependsOnTaskId}`);
      }
      if (task.missionId !== depTask.missionId) {
        throw new DagValidationError('Dependencies must belong to the same mission');
      }

      const missionTasks = this.listTasks(task.missionId);
      const edgeMap = new Map<string, string[]>(missionTasks.map((t) => [t.id, t.dependencies]));
      if (wouldCreateCycle(edgeMap, taskId, dependsOnTaskId)) {
        throw new DagValidationError(
          `Adding dependency ${taskId} -> ${dependsOnTaskId} would introduce a cycle`,
        );
      }

      this.conn.run(
        'INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)',
        taskId,
        dependsOnTaskId,
      );
    });
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.conn.get<Row>('SELECT * FROM tasks WHERE id = ?', taskId);
    if (!row) return null;
    const deps = this.conn
      .all<Row>('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?', taskId)
      .map((d) => str(d.depends_on_task_id));
    return mapTask(row, deps);
  }

  listTasks(missionId: string): TaskRecord[] {
    const rows = this.conn.all<Row>(
      'SELECT * FROM tasks WHERE mission_id = ? ORDER BY priority DESC, created_at ASC, id ASC',
      missionId,
    );
    if (rows.length === 0) return [];

    const ids = rows.map((r) => str(r.id));
    const depRows = this.conn.all<Row>(
      `SELECT task_id, depends_on_task_id FROM task_dependencies WHERE task_id IN (${placeholders(ids.length)})`,
      ...ids,
    );

    const depsByTask = new Map<string, string[]>();
    for (const d of depRows) {
      const tid = str(d.task_id);
      const list = depsByTask.get(tid) ?? [];
      list.push(str(d.depends_on_task_id));
      depsByTask.set(tid, list);
    }

    return rows.map((r) => mapTask(r, depsByTask.get(str(r.id)) ?? []));
  }

  updateTaskWorktree(
    taskId: string,
    branch: string,
    worktreePath: string,
    baseSha: string,
  ): TaskRecord {
    const updatedAt = nowIso();
    this.conn.run(
      'UPDATE tasks SET branch = ?, worktree_path = ?, base_sha = ?, updated_at = ? WHERE id = ?',
      branch,
      worktreePath,
      baseSha,
      updatedAt,
      taskId,
    );
    const updated = this.getTask(taskId);
    if (!updated) throw new Error(`Task not found: ${taskId}`);
    return updated;
  }

  transitionTask(
    taskId: string,
    toStatus: TaskStatus,
    actor: string,
    payload: Record<string, unknown> = {},
  ): { task: TaskRecord; event: EventRecord } {
    return this.conn.transaction(() => {
      const current = this.getTask(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);
      assertTaskTransition(current.status, toStatus);
      const updatedAt = nowIso();

      this.conn.run(
        'UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?',
        toStatus,
        updatedAt,
        taskId,
      );

      const event = this.appendEventInternal(current.missionId, 'task.status_changed', actor, {
        taskId,
        from: current.status,
        to: toStatus,
        ...payload,
      });

      return { task: { ...current, status: toStatus, updatedAt }, event };
    });
  }

  leaseNextReadyTasks(
    missionId: string,
    maxConcurrent: number,
    actor: string,
    onePerProvider = false,
  ): TaskRecord[] {
    const safeMax = Number.isFinite(maxConcurrent) ? Math.floor(maxConcurrent) : 1;
    const cappedMax = Math.max(1, Math.min(21, safeMax));
    const normalizeHint = (hint: string): string =>
      hint
        .trim()
        .replace(/\\/g, '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/\/+$/, '')
        .toLowerCase();
    const hintsOverlap = (a: string, b: string): boolean => {
      if (!a || !b) return false;
      return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    };

    return this.conn.transaction(() => {
      const all = this.listTasks(missionId);
      const byId = new Map(all.map((t) => [t.id, t]));

      for (const t of all) {
        if (t.status === 'backlog') {
          const allDepsDone = t.dependencies.every((depId) => byId.get(depId)?.status === 'done');
          if (allDepsDone) {
            const now = nowIso();
            this.conn.run(
              'UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?',
              'ready',
              now,
              t.id,
            );
            t.status = 'ready';
            t.updatedAt = now;
            this.appendEventInternal(missionId, 'task.status_changed', actor, {
              taskId: t.id,
              from: 'backlog',
              to: 'ready',
            });
          }
        }
      }

      const activeTasks = all.filter(
        (t) => t.status === 'leased' || t.status === 'running' || t.status === 'review',
      );
      let availableSlots = cappedMax - activeTasks.length;
      if (availableSlots <= 0) return [];

      const activeProviders = new Set(
        activeTasks.map((task) => task.providerPreference).filter((pref) => pref !== 'auto'),
      );
      const activeHints: string[] = [];
      for (const active of activeTasks) {
        for (const hint of active.fileOwnershipHints) {
          const norm = normalizeHint(hint);
          if (norm) activeHints.push(norm);
        }
      }

      const candidates = all.filter(
        (t) =>
          t.status === 'ready' &&
          t.dependencies.every((depId) => byId.get(depId)?.status === 'done'),
      );

      const leased: TaskRecord[] = [];
      for (const candidate of candidates) {
        if (availableSlots <= 0) break;
        if (
          onePerProvider &&
          candidate.providerPreference !== 'auto' &&
          activeProviders.has(candidate.providerPreference)
        ) {
          continue;
        }
        const candidateHints = candidate.fileOwnershipHints.map(normalizeHint).filter(Boolean);
        const collides = candidateHints.some((h) =>
          activeHints.some((active) => hintsOverlap(h, active)),
        );
        if (collides) continue;

        const now = nowIso();
        this.conn.run(
          'UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?',
          'leased',
          now,
          candidate.id,
        );
        candidate.status = 'leased';
        candidate.updatedAt = now;
        if (candidate.providerPreference !== 'auto') {
          activeProviders.add(candidate.providerPreference);
        }
        activeHints.push(...candidateHints);

        this.appendEventInternal(missionId, 'task.leased', actor, { taskId: candidate.id });
        leased.push(candidate);
        activeProviders.add(candidate.providerPreference);
        availableSlots -= 1;
      }

      return leased;
    });
  }

  // ── Task Attempts ─────────────────────────────────────────────────────────

  createTaskAttempt(input: CreateAttemptInput): TaskAttemptRecord {
    return this.conn.transaction(() => {
      const existing = this.getTaskAttemptByIdempotencyKey(input.idempotencyKey);
      if (existing) return existing;

      const startedAt = nowIso();
      this.conn.run(
        `INSERT INTO task_attempts (
          id, task_id, attempt_no, adapter, provider_session_id, pid, status,
          started_at, ended_at, exit_code, error_class, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
        input.id,
        input.taskId,
        input.attemptNo,
        input.adapter,
        input.providerSessionId ?? null,
        input.pid ?? null,
        'queued',
        startedAt,
        input.idempotencyKey,
      );

      return {
        id: input.id,
        taskId: input.taskId,
        attemptNo: input.attemptNo,
        adapter: input.adapter,
        providerSessionId: input.providerSessionId ?? null,
        pid: input.pid ?? null,
        status: 'queued' as const,
        startedAt,
        endedAt: null,
        exitCode: null,
        errorClass: null,
        idempotencyKey: input.idempotencyKey,
      };
    });
  }

  getTaskAttemptByIdempotencyKey(idempotencyKey: string): TaskAttemptRecord | null {
    const row = this.conn.get<Row>(
      'SELECT * FROM task_attempts WHERE idempotency_key = ?',
      idempotencyKey,
    );
    return row ? mapAttempt(row) : null;
  }

  listTaskAttempts(taskId: string): TaskAttemptRecord[] {
    return this.conn
      .all<Row>('SELECT * FROM task_attempts WHERE task_id = ? ORDER BY attempt_no ASC', taskId)
      .map((r) => mapAttempt(r));
  }

  listMissionAttempts(missionId: string): TaskAttemptRecord[] {
    return this.conn
      .all<Row>(
        `SELECT ta.* FROM task_attempts ta
         JOIN tasks t ON t.id = ta.task_id
         WHERE t.mission_id = ?
         ORDER BY ta.started_at ASC`,
        missionId,
      )
      .map((r) => mapAttempt(r));
  }

  updateTaskAttempt(
    attemptId: string,
    patch: {
      status?: RunStatus;
      pid?: number | null;
      providerSessionId?: string | null;
      exitCode?: number | null;
      errorClass?: FailureClass | null;
      endedAt?: string | null;
    },
  ): TaskAttemptRecord {
    return this.conn.transaction(() => {
      const existing = this.conn.get<Row>('SELECT * FROM task_attempts WHERE id = ?', attemptId);
      if (!existing) throw new Error(`Task attempt not found: ${attemptId}`);
      if (patch.status !== undefined && patch.status !== str(existing.status)) {
        assertRunTransition(str(existing.status) as RunStatus, patch.status);
      }

      const nextStatus = patch.status ?? str(existing.status);
      const nextPid = patch.pid !== undefined ? patch.pid : optNum(existing.pid);
      const nextSession =
        patch.providerSessionId !== undefined
          ? patch.providerSessionId
          : optStr(existing.provider_session_id);
      const nextExit = patch.exitCode !== undefined ? patch.exitCode : optNum(existing.exit_code);
      const nextError =
        patch.errorClass !== undefined ? patch.errorClass : optStr(existing.error_class);
      const nextEnded = patch.endedAt !== undefined ? patch.endedAt : optStr(existing.ended_at);

      this.conn.run(
        `UPDATE task_attempts
         SET status = ?, pid = ?, provider_session_id = ?, exit_code = ?, error_class = ?, ended_at = ?
         WHERE id = ?`,
        nextStatus,
        nextPid,
        nextSession,
        nextExit,
        nextError,
        nextEnded,
        attemptId,
      );

      return mapAttempt({
        ...existing,
        status: nextStatus,
        pid: nextPid,
        provider_session_id: nextSession,
        exit_code: nextExit,
        error_class: nextError,
        ended_at: nextEnded,
      });
    });
  }

  // ── Events ────────────────────────────────────────────────────────────────

  appendEvent(
    missionId: string,
    type: string,
    actor: string,
    payload: Record<string, unknown>,
  ): EventRecord {
    return this.conn.transaction(() => this.appendEventInternal(missionId, type, actor, payload));
  }

  private appendEventInternal(
    missionId: string,
    type: string,
    actor: string,
    payload: Record<string, unknown>,
  ): EventRecord {
    const seqRow = this.conn.get<{ maxSeq: number }>(
      'SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM events WHERE mission_id = ?',
      missionId,
    );
    const sequence = Number(seqRow?.maxSeq ?? 0) + 1;
    const id = randomUUID();
    const createdAt = nowIso();
    const sanitized = sanitizeUnknownPayload(payload) as Record<string, unknown>;

    this.conn.run(
      'INSERT INTO events (id, mission_id, sequence, type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      missionId,
      sequence,
      type,
      actor,
      JSON.stringify(sanitized),
      createdAt,
    );

    return { id, missionId, sequence, type, actor, payload: sanitized, createdAt };
  }

  listEvents(missionId: string, sinceSequence = 0, limit = 500): EventRecord[] {
    const rawLimit = Number.isFinite(limit) ? Math.floor(limit) : 500;
    const safeLimit = Math.max(1, Math.min(2000, rawLimit));
    return this.conn
      .all<Row>(
        'SELECT * FROM events WHERE mission_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?',
        missionId,
        sinceSequence,
        safeLimit,
      )
      .map(mapEvent);
  }

  /**
   * Prunes old L3 ephemeral stream logs (`agent.output`, `agent.heartbeat`, `agent.progress`)
   * older than `retentionDays`, while strictly retaining all audit/decision/approval/transition events.
   */
  pruneEphemeralEvents(retentionDays: number): number {
    const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 86_400_000).toISOString();
    const res = this.conn.run(
      `DELETE FROM events
       WHERE created_at < ?
         AND type IN ('agent.output', 'agent.heartbeat', 'agent.progress')`,
      cutoff,
    );
    return res.changes;
  }

  // ── Context Records & FTS5 ────────────────────────────────────────────────

  createContextRecord(input: CreateContextInput): StoredContextRecord {
    return this.conn.transaction(() => {
      const createdAt = nowIso();
      this.conn.run(
        `INSERT INTO context_records (
          id, project_id, mission_id, task_id, kind, title, body_or_path, sha256,
          source_event_id, source_commit, revision, verification_status, confidence, created_at, superseded_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        input.id,
        input.projectId,
        input.missionId,
        input.taskId,
        input.kind,
        input.title,
        input.bodyOrPath,
        input.sha256,
        input.sourceEventId,
        input.sourceCommit,
        input.revision,
        input.verificationStatus,
        input.confidence,
        createdAt,
      );

      if (input.supersedesId) {
        const previous = this.conn.get<Row>(
          'SELECT project_id FROM context_records WHERE id = ?',
          input.supersedesId,
        );
        if (!previous || str(previous.project_id) !== input.projectId) {
          throw new Error(
            `Context record ${input.supersedesId} does not belong to project ${input.projectId}.`,
          );
        }
        this.conn.run(
          'UPDATE context_records SET superseded_by = ?, verification_status = ? WHERE id = ?',
          input.id,
          'superseded',
          input.supersedesId,
        );
      }

      return {
        id: input.id,
        projectId: input.projectId,
        missionId: input.missionId,
        taskId: input.taskId,
        kind: input.kind,
        title: input.title,
        bodyOrPath: input.bodyOrPath,
        sha256: input.sha256,
        sourceEventId: input.sourceEventId,
        sourceCommit: input.sourceCommit,
        revision: input.revision,
        verificationStatus: input.verificationStatus,
        confidence: input.confidence,
        createdAt,
        supersededBy: null,
      };
    });
  }

  listContextRecords(
    missionId: string,
    kind?: ContextRecordKind,
    includeSuperseded = false,
  ): StoredContextRecord[] {
    const clauses = ['mission_id = ?'];
    const params: SQLInputValue[] = [missionId];
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    if (!includeSuperseded) {
      clauses.push('superseded_by IS NULL');
    }
    return this.conn
      .all<Row>(
        `SELECT * FROM context_records WHERE ${clauses.join(' AND ')} ORDER BY revision DESC, created_at DESC`,
        ...params,
      )
      .map((r) => mapContextRecord(r));
  }

  searchContextRecords(projectId: string, query: string, limit = 20): StoredContextRecord[] {
    const tokens = query
      .replace(/[^\p{L}\p{N}_\s-]/gu, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 8);
    if (tokens.length === 0) return [];

    const rawLimit = Number.isFinite(limit) ? Math.floor(limit) : 20;
    const safeLimit = Math.max(1, Math.min(100, rawLimit));
    const ftsQuery = tokens.map((t) => `"${t}"`).join(' OR ');
    return this.conn
      .all<Row>(
        `SELECT cr.*
         FROM context_records_fts fts
         JOIN context_records cr ON cr.id = fts.record_id
         WHERE fts.project_id = ?
           AND cr.superseded_by IS NULL
           AND cr.verification_status != 'rejected'
           AND context_records_fts MATCH ?
         ORDER BY bm25(context_records_fts), cr.revision DESC
         LIMIT ?`,
        projectId,
        ftsQuery,
        safeLimit,
      )
      .map((r) => mapContextRecord(r));
  }

  // ── Decisions ─────────────────────────────────────────────────────────────

  createDecision(input: CreateDecisionInput): DecisionRecord {
    const createdAt = nowIso();
    return this.conn.transaction(() => {
      this.conn.run(
        `INSERT INTO decisions (id, mission_id, key, question, choice, rationale, approver, revision, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.id,
        input.missionId,
        input.key,
        input.question,
        input.choice,
        input.rationale,
        input.approver,
        input.revision,
        createdAt,
      );

      this.appendEventInternal(input.missionId, 'decision.recorded', input.approver, {
        decisionId: input.id,
        key: input.key,
        revision: input.revision,
        choice: input.choice,
      });

      return { ...input, createdAt };
    });
  }

  listDecisions(missionId: string): DecisionRecord[] {
    return this.conn
      .all<Row>(
        'SELECT * FROM decisions WHERE mission_id = ? ORDER BY revision DESC, created_at DESC',
        missionId,
      )
      .map((r) => mapDecision(r));
  }

  // ── Approvals ─────────────────────────────────────────────────────────────

  createApproval(input: CreateApprovalInput): ApprovalRecord {
    const requestedAt = nowIso();
    const resolvedAt = input.status === 'pending' ? null : requestedAt;
    const sanitized = sanitizeUnknownPayload(input.evidence) as Record<string, unknown>;

    return this.conn.transaction(() => {
      this.conn.run(
        `INSERT INTO approvals (id, mission_id, task_id, action, status, requested_at, resolved_at, actor, evidence_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.id,
        input.missionId,
        input.taskId,
        input.action,
        input.status,
        requestedAt,
        resolvedAt,
        input.actor,
        JSON.stringify(sanitized),
      );

      this.appendEventInternal(input.missionId, 'approval.created', input.actor ?? 'orchestrator', {
        approvalId: input.id,
        taskId: input.taskId,
        action: input.action,
        status: input.status,
      });

      return {
        id: input.id,
        missionId: input.missionId,
        taskId: input.taskId,
        action: input.action,
        status: input.status,
        requestedAt,
        resolvedAt,
        actor: input.actor,
        evidence: sanitized,
      };
    });
  }

  resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
    actor: string,
  ): ApprovalRecord {
    return this.conn.transaction(() => {
      const existing = this.getApproval(approvalId);
      if (!existing) throw new Error(`Approval not found: ${approvalId}`);
      if (existing.status !== 'pending') {
        throw new Error(`Approval ${approvalId} is already ${existing.status}`);
      }
      const resolvedAt = nowIso();
      this.conn.run(
        'UPDATE approvals SET status = ?, resolved_at = ?, actor = ? WHERE id = ?',
        decision,
        resolvedAt,
        actor,
        approvalId,
      );

      this.appendEventInternal(existing.missionId, 'approval.resolved', actor, {
        approvalId,
        action: existing.action,
        decision,
      });

      return { ...existing, status: decision, resolvedAt, actor };
    });
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    const row = this.conn.get<Row>('SELECT * FROM approvals WHERE id = ?', approvalId);
    return row ? mapApproval(row) : null;
  }

  listApprovals(missionId: string): ApprovalRecord[] {
    return this.conn
      .all<Row>(
        'SELECT * FROM approvals WHERE mission_id = ? ORDER BY requested_at DESC, rowid DESC',
        missionId,
      )
      .map((r) => mapApproval(r));
  }

  // ── Artifacts & Merge Attempts ────────────────────────────────────────────

  createArtifact(input: CreateArtifactInput): ArtifactRecord {
    const createdAt = nowIso();
    this.conn.run(
      'INSERT INTO artifacts (id, task_id, type, path, sha256, source_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      input.id,
      input.taskId,
      input.type,
      input.path,
      input.sha256,
      input.sourceCommit,
      createdAt,
    );
    return { ...input, createdAt };
  }

  listArtifacts(taskId: string): ArtifactRecord[] {
    return this.conn
      .all<Row>(
        'SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC, rowid DESC',
        taskId,
      )
      .map((r) => mapArtifact(r));
  }

  createMergeAttempt(input: CreateMergeAttemptInput): MergeAttemptRecord {
    const createdAt = nowIso();
    this.conn.run(
      `INSERT INTO merge_attempts (
        id, task_id, integration_sha_before, task_sha, status, conflict_files_json,
        test_result_json, integration_sha_after, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.taskId,
      input.integrationShaBefore,
      input.taskSha,
      input.status,
      JSON.stringify(input.conflictFiles),
      input.testResult ? JSON.stringify(input.testResult) : null,
      input.integrationShaAfter,
      createdAt,
    );
    return { ...input, createdAt };
  }

  listMergeAttempts(taskId: string): MergeAttemptRecord[] {
    return this.conn
      .all<Row>('SELECT * FROM merge_attempts WHERE task_id = ? ORDER BY created_at DESC', taskId)
      .map((r) => mapMergeAttempt(r));
  }

  // ── Capabilities ──────────────────────────────────────────────────────────

  saveCapability(report: CapabilityReport): void {
    this.conn.run(
      `INSERT INTO agent_capabilities (id, provider, binary_path, cli_version, feature_json, checked_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         binary_path = excluded.binary_path,
         cli_version = excluded.cli_version,
         feature_json = excluded.feature_json,
         checked_at = excluded.checked_at`,
      randomUUID(),
      report.provider,
      report.binaryPath,
      report.cliVersion,
      JSON.stringify(report),
      report.checkedAt,
    );
  }

  listCapabilities(): CapabilityReport[] {
    return this.conn
      .all<Row>('SELECT feature_json FROM agent_capabilities')
      .map((r) => CapabilityReportSchema.parse(JSON.parse(str(r.feature_json))));
  }

  pruneCapabilities(keepProviderIds: readonly string[]): number {
    const rows = this.conn.all<Row>('SELECT provider FROM agent_capabilities');
    const keep = new Set(keepProviderIds);
    let removed = 0;
    for (const row of rows) {
      const provider = str(row.provider);
      if (!keep.has(provider)) {
        removed += this.conn.run(
          'DELETE FROM agent_capabilities WHERE provider = ?',
          provider,
        ).changes;
      }
    }
    return removed;
  }

  // ── Crash Recovery & Online Backup ────────────────────────────────────────

  reconcileInterruptedRuns(isProcessAlive: (pid: number) => boolean): ReconcileReport {
    return this.conn.transaction(() => {
      const inFlight = this.conn.all<Row>(
        "SELECT * FROM task_attempts WHERE status IN ('queued', 'starting', 'running')",
      );

      const blockedTasks = new Set<string>();
      const affectedMissions = new Set<string>();
      let reconciledAttempts = 0;
      const now = nowIso();

      for (const row of inFlight) {
        const pid = optNum(row.pid);
        if (pid !== null && isProcessAlive(pid)) continue;

        this.conn.run(
          'UPDATE task_attempts SET status = ?, error_class = ?, ended_at = ? WHERE id = ?',
          'unknown',
          'unknown_process_state',
          now,
          str(row.id),
        );
        reconciledAttempts += 1;

        const task = this.getTask(str(row.task_id));
        if (task && (task.status === 'leased' || task.status === 'running')) {
          this.conn.run(
            'UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?',
            'blocked',
            now,
            task.id,
          );
          blockedTasks.add(task.id);
          affectedMissions.add(task.missionId);

          this.appendEventInternal(task.missionId, 'recovery.run_reconciled', 'system', {
            taskId: task.id,
            attemptId: str(row.id),
            previousStatus: str(row.status),
            newStatus: 'unknown',
            reason: 'Process not running after restart; operator reconciliation required.',
          });
        }
      }

      const stuckTasks = this.conn.all<Row>(
        "SELECT id, mission_id FROM tasks WHERE status IN ('leased', 'running', 'review')",
      );
      for (const tRow of stuckTasks) {
        const tid = str(tRow.id);
        if (blockedTasks.has(tid)) continue;
        const attempts = this.listTaskAttempts(tid);
        const hasLive = attempts.some(
          (a) =>
            (a.status === 'queued' || a.status === 'starting' || a.status === 'running') &&
            a.pid !== null &&
            isProcessAlive(a.pid),
        );
        if (!hasLive) {
          this.conn.run(
            'UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?',
            'blocked',
            now,
            tid,
          );
          blockedTasks.add(tid);
          affectedMissions.add(str(tRow.mission_id));
          this.appendEventInternal(str(tRow.mission_id), 'recovery.lease_cleared', 'system', {
            taskId: tid,
            reason: 'Task lease had no active process after restart; moved to blocked.',
          });
        }
      }

      return {
        reconciledAttempts,
        blockedTasks: [...blockedTasks],
        affectedMissions: [...affectedMissions],
      };
    });
  }

  async backupTo(destinationPath: string): Promise<void> {
    await this.conn.backupTo(destinationPath);
  }

  close(): void {
    this.conn.close();
  }
}
