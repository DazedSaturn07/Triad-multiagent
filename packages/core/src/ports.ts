import type {
  AgentEvent,
  AgentTask,
  ApprovalAction,
  ApprovalRecord,
  ApprovalStatus,
  ArtifactRecord,
  CapabilityReport,
  ContextRecordKind,
  CritiqueReport,
  DecisionRecord,
  EventRecord,
  FailureClass,
  MergeAttemptRecord,
  MergeAttemptStatus,
  MergePreview,
  Mission,
  MissionDetail,
  MissionProviders,
  MissionStatus,
  Plan,
  PlanRecord,
  PlanStatus,
  Project,
  ProviderId,
  ProviderKind,
  ProviderPreference,
  RunStatus,
  StoredContextRecord,
  TaskAttemptRecord,
  TaskRecord,
  TaskStatus,
  TestEvidence,
  VerificationStatus,
} from '@triad/contracts';

export interface CreateProjectInput {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
}

export interface CreateMissionInput {
  id: string;
  projectId: string;
  prompt: string;
  providers?: MissionProviders;
}

export interface SavePlanInput {
  id: string;
  missionId: string;
  revision: number;
  markdown: string;
  planJson: Plan;
  critiques: CritiqueReport[];
  status: PlanStatus;
}

export interface CreateTaskInput {
  id: string;
  missionId: string;
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  fileOwnershipHints: string[];
  status: TaskStatus;
  priority: number;
  providerPreference: ProviderPreference;
  dependencies: string[];
}

export interface CreateAttemptInput {
  id: string;
  taskId: string;
  attemptNo: number;
  adapter: ProviderId;
  idempotencyKey: string;
  pid?: number | null;
  providerSessionId?: string | null;
}

export interface CreateContextInput {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  kind: ContextRecordKind;
  title: string;
  bodyOrPath: string;
  sha256: string;
  sourceEventId: string | null;
  sourceCommit: string | null;
  revision: number;
  verificationStatus: VerificationStatus;
  confidence: number | null;
  supersedesId?: string | null;
}

export interface CreateDecisionInput {
  id: string;
  missionId: string;
  key: string;
  question: string;
  choice: string;
  rationale: string;
  approver: string;
  revision: number;
}

export interface CreateApprovalInput {
  id: string;
  missionId: string;
  taskId: string | null;
  action: ApprovalAction;
  status: ApprovalStatus;
  actor: string | null;
  evidence: Record<string, unknown>;
}

export interface CreateMergeAttemptInput {
  id: string;
  taskId: string;
  integrationShaBefore: string;
  taskSha: string;
  status: MergeAttemptStatus;
  conflictFiles: string[];
  testResult: TestEvidence | null;
  integrationShaAfter: string | null;
}

export interface CreateArtifactInput {
  id: string;
  taskId: string;
  type: string;
  path: string;
  sha256: string;
  sourceCommit: string | null;
}

export interface ReconcileReport {
  reconciledAttempts: number;
  blockedTasks: string[];
  affectedMissions: string[];
}

export interface TriadRepository {
  // Projects
  upsertProject(input: CreateProjectInput): Project;
  getProject(id: string): Project | null;
  getProjectByPath(repoPath: string): Project | null;
  listProjects(): Project[];
  deleteProjectData(projectId: string): boolean;

  // Missions
  createMission(input: CreateMissionInput): Mission;
  getMission(id: string): Mission | null;
  listMissions(projectId: string): Mission[];
  transitionMission(
    missionId: string,
    toStatus: MissionStatus,
    actor: string,
    payload?: Record<string, unknown>,
    approvedPlanRevision?: number,
  ): { mission: Mission; event: EventRecord };
  getMissionDetail(missionId: string, eventLimit?: number): MissionDetail | null;

  // Plans
  savePlan(input: SavePlanInput): PlanRecord;
  updatePlanStatus(
    planId: string,
    status: PlanStatus,
    critiques?: CritiqueReport[],
    update?: Pick<PlanRecord, 'planJson' | 'markdown'>,
  ): PlanRecord;
  listPlans(missionId: string): PlanRecord[];
  getPlan(missionId: string, revision: number): PlanRecord | null;

  // Tasks & DAG
  createTasksForMission(missionId: string, tasks: CreateTaskInput[]): TaskRecord[];
  addTaskDependency(taskId: string, dependsOnTaskId: string): void;
  getTask(taskId: string): TaskRecord | null;
  listTasks(missionId: string): TaskRecord[];
  updateTaskWorktree(
    taskId: string,
    branch: string,
    worktreePath: string,
    baseSha: string,
  ): TaskRecord;
  transitionTask(
    taskId: string,
    toStatus: TaskStatus,
    actor: string,
    payload?: Record<string, unknown>,
  ): { task: TaskRecord; event: EventRecord };
  leaseNextReadyTasks(
    missionId: string,
    maxConcurrent: number,
    actor: string,
    onePerProvider?: boolean,
  ): TaskRecord[];

  // Task attempts
  createTaskAttempt(input: CreateAttemptInput): TaskAttemptRecord;
  getTaskAttemptByIdempotencyKey(idempotencyKey: string): TaskAttemptRecord | null;
  listTaskAttempts(taskId: string): TaskAttemptRecord[];
  listMissionAttempts(missionId: string): TaskAttemptRecord[];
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
  ): TaskAttemptRecord;

  // Events
  appendEvent(
    missionId: string,
    type: string,
    actor: string,
    payload: Record<string, unknown>,
  ): EventRecord;
  listEvents(missionId: string, sinceSequence?: number, limit?: number): EventRecord[];

  // Context & FTS5
  createContextRecord(input: CreateContextInput): StoredContextRecord;
  listContextRecords(
    missionId: string,
    kind?: ContextRecordKind,
    includeSuperseded?: boolean,
  ): StoredContextRecord[];
  searchContextRecords(projectId: string, query: string, limit?: number): StoredContextRecord[];

  // Decisions
  createDecision(input: CreateDecisionInput): DecisionRecord;
  listDecisions(missionId: string): DecisionRecord[];

  // Approvals
  createApproval(input: CreateApprovalInput): ApprovalRecord;
  resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected' | 'superseded',
    actor: string,
  ): ApprovalRecord;
  getApproval(approvalId: string): ApprovalRecord | null;
  listApprovals(missionId: string): ApprovalRecord[];

  // Artifacts & Merge attempts
  createArtifact(input: CreateArtifactInput): ArtifactRecord;
  listArtifacts(taskId: string): ArtifactRecord[];
  createMergeAttempt(input: CreateMergeAttemptInput): MergeAttemptRecord;
  listMergeAttempts(taskId: string): MergeAttemptRecord[];

  // Capabilities
  saveCapability(report: CapabilityReport): void;
  listCapabilities(): CapabilityReport[];
  /** Deletes cached capability reports for providers not in `keepProviderIds`. */
  pruneCapabilities(keepProviderIds: readonly string[]): number;

  // Recovery, Retention & Backup
  reconcileInterruptedRuns(isProcessAlive: (pid: number) => boolean): ReconcileReport;
  pruneEphemeralEvents(retentionDays: number): number;
  backupTo(destinationPath: string): Promise<void>;
  close(): void;
}

export interface GitPort {
  initializeRepository?(path: string): Promise<void>;
  inspectRepository(inputPath: string): Promise<{
    rootPath: string;
    name: string;
    defaultBranch: string;
    headSha: string;
    isClean: boolean;
    dirtyFiles: string[];
  }>;
  createWorktree(params: {
    repoPath: string;
    missionId: string;
    taskId: string;
    baseSha: string;
  }): Promise<{ branch: string; worktreePath: string; baseSha: string }>;
  removeWorktree(params: {
    repoPath: string;
    worktreePath: string;
    allowDirty?: boolean;
  }): Promise<void>;
  inspectWorktree(params: { worktreePath: string; baseSha: string }): Promise<{
    headSha: string;
    hasNewCommit: boolean;
    changedFiles: string[];
    uncommittedFiles: string[];
    diffStat: string;
    diffPreview: string;
  }>;
  previewMerge(params: {
    repoPath: string;
    taskId: string;
    taskBranch: string;
    baseSha: string;
    targetBranch: string;
  }): Promise<MergePreview>;
  commitWorktreeChanges(params: {
    worktreePath: string;
    message: string;
    isPathAllowed?: (path: string) => boolean;
    maxFiles?: number;
  }): Promise<{ committed: boolean; headSha: string; files: string[]; rejectedFiles: string[] }>;
  integrateTaskBranch(params: {
    repoPath: string;
    taskBranch: string;
    targetBranch: string;
    expectedTargetSha: string;
    expectedTaskSha?: string;
    runVerification?: (integrationWorktreePath: string) => Promise<TestEvidence>;
  }): Promise<{
    merged: boolean;
    status: 'merged' | 'conflict' | 'test_failed' | 'aborted';
    integrationShaBefore: string;
    taskSha: string;
    conflictFiles: string[];
    testResult: TestEvidence | null;
    integrationShaAfter: string | null;
    message: string;
  }>;
}

export interface AdapterRunPortRequest {
  readonly runId: string;
  readonly task: AgentTask;
  readonly prompt: string;
  readonly readOnly?: boolean;
  readonly maxLogBytes?: number;
}

export interface AdapterRunPortOutcome {
  readonly runId: string;
  readonly status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  readonly exitCode: number | null;
  readonly errorClass: FailureClass | null;
  readonly providerSessionId: string | null;
  readonly finalText: string;
  readonly stderrSummary: string;
  readonly durationMs: number;
}

export interface AdapterPort {
  readonly id: ProviderId;
  readonly kind?: ProviderKind;
  probe(): Promise<CapabilityReport>;
  start(
    request: AdapterRunPortRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<{ runId: string; pid: number | null; done: Promise<AdapterRunPortOutcome> }>;
  cancel(runId: string): Promise<void>;
}
