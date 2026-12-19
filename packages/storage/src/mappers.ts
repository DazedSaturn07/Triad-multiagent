import {
  ApprovalActionSchema,
  ApprovalStatusSchema,
  ContextRecordKindSchema,
  CritiqueReportSchema,
  FailureClassSchema,
  MergeAttemptStatusSchema,
  MissionProvidersSchema,
  MissionStatusSchema,
  PlanSchema,
  PlanStatusSchema,
  ProviderIdSchema,
  RunStatusSchema,
  TaskStatusSchema,
  TestEvidenceSchema,
  VerificationStatusSchema,
  type ApprovalRecord,
  type ArtifactRecord,
  type DecisionRecord,
  type EventRecord,
  type MergeAttemptRecord,
  type Mission,
  type PlanRecord,
  type Project,
  type StoredContextRecord,
  type TaskAttemptRecord,
  type TaskRecord,
} from '@triad/contracts';

export type SqlRow = Record<string, unknown>;

function parseJsonStrict<T>(raw: unknown, label: string): T {
  if (typeof raw !== 'string') {
    throw new Error(`Expected JSON string for ${label}.`);
  }
  return JSON.parse(raw) as T;
}

function parseJsonObject(raw: unknown, fallback: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback;
  } catch {
    return fallback;
  }
}

export function str(v: unknown): string {
  return String(v ?? '');
}

export function optStr(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

export function optNum(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

export function mapEvent(row: SqlRow): EventRecord {
  return {
    id: str(row.id),
    missionId: str(row.mission_id),
    sequence: Number(row.sequence),
    type: str(row.type),
    actor: str(row.actor),
    payload: parseJsonObject(row.payload_json, {}),
    createdAt: str(row.created_at),
  };
}

export function mapProject(row: SqlRow): Project {
  return {
    id: str(row.id),
    name: str(row.name),
    repoPath: str(row.repo_path),
    defaultBranch: str(row.default_branch),
    createdAt: str(row.created_at),
  };
}

export function mapMission(row: SqlRow): Mission {
  return {
    id: str(row.id),
    projectId: str(row.project_id),
    prompt: str(row.prompt),
    ...(row.providers_json == null
      ? {}
      : { providers: MissionProvidersSchema.parse(JSON.parse(str(row.providers_json))) }),
    status: MissionStatusSchema.parse(str(row.status)),
    approvedPlanRevision: Number(row.approved_plan_revision),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapPlan(row: SqlRow): PlanRecord {
  return {
    id: str(row.id),
    missionId: str(row.mission_id),
    revision: Number(row.revision),
    markdown: str(row.markdown),
    planJson: PlanSchema.parse(JSON.parse(str(row.plan_json))),
    critiques: CritiqueReportSchema.array().parse(JSON.parse(str(row.critiques_json))),
    status: PlanStatusSchema.parse(str(row.status)),
    createdAt: str(row.created_at),
  };
}

export function mapTask(row: SqlRow, dependencies: string[]): TaskRecord {
  const criteria = parseJsonStrict<unknown>(
    row.acceptance_criteria_json,
    'acceptance_criteria_json',
  );
  const hints = parseJsonStrict<unknown>(
    row.file_ownership_hints_json,
    'file_ownership_hints_json',
  );
  if (!Array.isArray(criteria) || !criteria.every((c) => typeof c === 'string')) {
    throw new Error(`Corrupted acceptance_criteria_json for task ${str(row.id)}.`);
  }
  if (!Array.isArray(hints) || !hints.every((h) => typeof h === 'string')) {
    throw new Error(`Corrupted file_ownership_hints_json for task ${str(row.id)}.`);
  }
  return {
    id: str(row.id),
    missionId: str(row.mission_id),
    title: str(row.title),
    objective: str(row.objective),
    acceptanceCriteria: criteria,
    fileOwnershipHints: hints,
    status: TaskStatusSchema.parse(str(row.status)),
    priority: Number(row.priority),
    providerPreference: ProviderIdSchema.parse(str(row.provider_preference)),
    branch: optStr(row.branch),
    worktreePath: optStr(row.worktree_path),
    baseSha: optStr(row.base_sha),
    dependencies,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapAttempt(row: SqlRow): TaskAttemptRecord {
  const rawErr = optStr(row.error_class);
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    attemptNo: Number(row.attempt_no),
    adapter: ProviderIdSchema.parse(str(row.adapter)),
    providerSessionId: optStr(row.provider_session_id),
    pid: optNum(row.pid),
    status: RunStatusSchema.parse(str(row.status)),
    startedAt: str(row.started_at),
    endedAt: optStr(row.ended_at),
    exitCode: optNum(row.exit_code),
    errorClass: rawErr ? FailureClassSchema.parse(rawErr) : null,
    idempotencyKey: str(row.idempotency_key),
  };
}

export function mapContextRecord(row: SqlRow): StoredContextRecord {
  return {
    id: str(row.id),
    projectId: str(row.project_id),
    missionId: optStr(row.mission_id),
    taskId: optStr(row.task_id),
    kind: ContextRecordKindSchema.parse(str(row.kind)),
    title: str(row.title),
    bodyOrPath: str(row.body_or_path),
    sha256: str(row.sha256),
    sourceEventId: optStr(row.source_event_id),
    sourceCommit: optStr(row.source_commit),
    revision: Number(row.revision),
    verificationStatus: VerificationStatusSchema.parse(str(row.verification_status)),
    confidence: optNum(row.confidence),
    createdAt: str(row.created_at),
    supersededBy: optStr(row.superseded_by),
  };
}

export function mapDecision(row: SqlRow): DecisionRecord {
  return {
    id: str(row.id),
    missionId: str(row.mission_id),
    key: str(row.key),
    question: str(row.question),
    choice: str(row.choice),
    rationale: str(row.rationale),
    approver: str(row.approver),
    revision: Number(row.revision),
    createdAt: str(row.created_at),
  };
}

export function mapApproval(row: SqlRow): ApprovalRecord {
  return {
    id: str(row.id),
    missionId: str(row.mission_id),
    taskId: optStr(row.task_id),
    action: ApprovalActionSchema.parse(str(row.action)),
    status: ApprovalStatusSchema.parse(str(row.status)),
    requestedAt: str(row.requested_at),
    resolvedAt: optStr(row.resolved_at),
    actor: optStr(row.actor),
    evidence: parseJsonObject(row.evidence_json, {}),
  };
}

export function mapArtifact(row: SqlRow): ArtifactRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    type: str(row.type),
    path: str(row.path),
    sha256: str(row.sha256),
    sourceCommit: optStr(row.source_commit),
    createdAt: str(row.created_at),
  };
}

export function mapMergeAttempt(row: SqlRow): MergeAttemptRecord {
  const testResult = row.test_result_json
    ? TestEvidenceSchema.parse(JSON.parse(str(row.test_result_json)))
    : null;
  const conflicts = parseJsonStrict<unknown>(row.conflict_files_json, 'conflict_files_json');
  if (!Array.isArray(conflicts) || !conflicts.every((c) => typeof c === 'string')) {
    throw new Error(`Corrupted conflict_files_json for merge attempt ${str(row.id)}.`);
  }
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    integrationShaBefore: str(row.integration_sha_before),
    taskSha: str(row.task_sha),
    status: MergeAttemptStatusSchema.parse(str(row.status)),
    conflictFiles: conflicts,
    testResult,
    integrationShaAfter: optStr(row.integration_sha_after),
    createdAt: str(row.created_at),
  };
}
