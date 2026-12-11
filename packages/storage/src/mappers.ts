import {
  CritiqueReportSchema,
  PlanSchema,
  MissionProvidersSchema,
  TestEvidenceSchema,
  type ApprovalAction,
  type ApprovalRecord,
  type ApprovalStatus,
  type ArtifactRecord,
  type ContextRecordKind,
  type DecisionRecord,
  type EventRecord,
  type FailureClass,
  type MergeAttemptRecord,
  type MergeAttemptStatus,
  type Mission,
  type MissionStatus,
  type PlanRecord,
  type PlanStatus,
  type Project,
  type ProviderId,
  type ProviderPreference,
  type RunStatus,
  type StoredContextRecord,
  type TaskAttemptRecord,
  type TaskRecord,
  type TaskStatus,
  type VerificationStatus,
} from '@triad/contracts';

export type SqlRow = Record<string, unknown>;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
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
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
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
    status: str(row.status) as MissionStatus,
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
    status: str(row.status) as PlanStatus,
    createdAt: str(row.created_at),
  };
}

export function mapTask(row: SqlRow, dependencies: string[]): TaskRecord {
  return {
    id: str(row.id),
    missionId: str(row.mission_id),
    title: str(row.title),
    objective: str(row.objective),
    acceptanceCriteria: parseJson<string[]>(row.acceptance_criteria_json, []),
    fileOwnershipHints: parseJson<string[]>(row.file_ownership_hints_json, []),
    status: str(row.status) as TaskStatus,
    priority: Number(row.priority),
    providerPreference: str(row.provider_preference) as ProviderPreference,
    branch: optStr(row.branch),
    worktreePath: optStr(row.worktree_path),
    baseSha: optStr(row.base_sha),
    dependencies,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapAttempt(row: SqlRow): TaskAttemptRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    attemptNo: Number(row.attempt_no),
    adapter: str(row.adapter) as ProviderId,
    providerSessionId: optStr(row.provider_session_id),
    pid: optNum(row.pid),
    status: str(row.status) as RunStatus,
    startedAt: str(row.started_at),
    endedAt: optStr(row.ended_at),
    exitCode: optNum(row.exit_code),
    errorClass: optStr(row.error_class) as FailureClass | null,
    idempotencyKey: str(row.idempotency_key),
  };
}

export function mapContextRecord(row: SqlRow): StoredContextRecord {
  return {
    id: str(row.id),
    projectId: str(row.project_id),
    missionId: optStr(row.mission_id),
    taskId: optStr(row.task_id),
    kind: str(row.kind) as ContextRecordKind,
    title: str(row.title),
    bodyOrPath: str(row.body_or_path),
    sha256: str(row.sha256),
    sourceEventId: optStr(row.source_event_id),
    sourceCommit: optStr(row.source_commit),
    revision: Number(row.revision),
    verificationStatus: str(row.verification_status) as VerificationStatus,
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
    action: str(row.action) as ApprovalAction,
    status: str(row.status) as ApprovalStatus,
    requestedAt: str(row.requested_at),
    resolvedAt: optStr(row.resolved_at),
    actor: optStr(row.actor),
    evidence: parseJson<Record<string, unknown>>(row.evidence_json, {}),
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
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    integrationShaBefore: str(row.integration_sha_before),
    taskSha: str(row.task_sha),
    status: str(row.status) as MergeAttemptStatus,
    conflictFiles: parseJson<string[]>(row.conflict_files_json, []),
    testResult,
    integrationShaAfter: optStr(row.integration_sha_after),
    createdAt: str(row.created_at),
  };
}
