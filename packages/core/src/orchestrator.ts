import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import {
  AgentTaskSchema,
  MissionProvidersSchema,
  PlanSchema,
  ReviewVerdictSchema,
  type MissionProviders,
  type ReviewVerdict,
  type TaskAttemptRecord,
  isProtectedPath,
  normalizeWorkerPath,
  redactPayloadSecrets,
  TriadConfigSchema,
  WorkerReportSchema,
  sanitizeStreamText,
  type ApprovalRecord,
  type CapabilityReport,
  type ContextRecordKind,
  type DecisionRecord,
  type ExportLocation,
  type FailureClass,
  type MergePreview,
  type MergeResult,
  type Mission,
  type MissionDetail,
  type MissionMetrics,
  type Plan,
  type PlanRecord,
  type Project,
  type ProviderId,
  type ProviderTestResult,
  type StoredContextRecord,
  type TaskRecord,
  type TestEvidence,
  type TriadConfig,
  type WorkerReport,
} from '@triad/contracts';
import { buildContextPacket, checkPacketStaleness, type ContextPacket } from './context-builder.js';
import { MissionEventBus } from './event-bus.js';
import { exportMissionReport } from './exporter.js';
import { CONTEXT_PACKET_CHARS_FIELD, computeMissionMetrics } from './metrics.js';
import {
  buildStructuredPlan,
  formatPlanMarkdown,
  runIndependentCritiques,
  tryGenerateLivePlan,
  tryRunLiveCritique,
} from './planner.js';
import { composeWorkerPrompt } from './prompts.js';
import { projectDataPath } from './project-data.js';
import { isProcessAlive } from './process-control.js';
import { evaluateTaskDiffReview, runLiveTaskReview } from './reviewer.js';
import { validateTaskDag } from './state-machine.js';
import type { AdapterPort, GitPort, ReconcileReport, TriadRepository } from './ports.js';

export class OrchestratorError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, retryable = false, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OrchestratorError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export interface OrchestratorOptions {
  readonly repo: TriadRepository;
  readonly git: GitPort;
  /** Adapters keyed by provider id. Replace them at runtime with `setAdapters`. */
  readonly adapters: ReadonlyMap<ProviderId, AdapterPort>;
  readonly eventBus?: MissionEventBus;
  readonly config?: Partial<TriadConfig>;
  readonly onConfigUpdated?: (config: TriadConfig) => void;
  readonly backupDir?: string;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly runIntegrationVerification?: (integrationWorktreePath: string) => Promise<TestEvidence>;
  /** Prefer mock adapter even when live CLIs are detected (useful for demos and offline tests). */
  readonly preferMockExecution?: boolean;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function tryExtractWorkerReport(rawText: string): WorkerReport | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const result = WorkerReportSchema.safeParse(parsed);
      if (result.success) return result.data;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

type WorktreeInspection = Awaited<ReturnType<GitPort['inspectWorktree']>>;

interface PendingTaskReview {
  attemptId: string;
  headSha: string;
  workerReport: WorkerReport | null;
}

export class TriadOrchestrator {
  readonly repo: TriadRepository;
  readonly git: GitPort;
  readonly eventBus: MissionEventBus;
  private adapters: ReadonlyMap<ProviderId, AdapterPort>;
  private config: TriadConfig;
  private readonly onConfigUpdated?: (config: TriadConfig) => void;
  private readonly backupDir?: string;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly runIntegrationVerification?: (worktreePath: string) => Promise<TestEvidence>;
  private readonly preferMockExecution: boolean;

  // Holds the adapter instance so a run can still be cancelled after the registry is rebuilt.
  private readonly activeRunByTask = new Map<
    string,
    { runId: string; adapter: AdapterPort; cancelled: boolean }
  >();
  private readonly planningMissions = new Set<string>();
  private readonly integratingMissions = new Set<string>();

  constructor(options: OrchestratorOptions) {
    this.repo = options.repo;
    this.git = options.git;
    this.adapters = options.adapters;
    this.eventBus = options.eventBus ?? new MissionEventBus();
    this.config = TriadConfigSchema.parse({
      ...(options.preferMockExecution ? { executionMode: 'mock' } : {}),
      ...(options.config ?? {}),
    });
    this.onConfigUpdated = options.onConfigUpdated;
    this.backupDir = options.backupDir;
    this.isProcessAlive = options.isProcessAlive ?? isProcessAlive;
    this.runIntegrationVerification = options.runIntegrationVerification;
    this.preferMockExecution = options.preferMockExecution ?? false;
  }

  getConfig(): TriadConfig {
    return structuredClone(this.config);
  }

  /** Cancels all active worker/reviewer runs cleanly (called during desktop shutdown). */
  async shutdown(): Promise<void> {
    const entries = [...this.activeRunByTask.values()];
    await Promise.allSettled(
      entries.map(async (entry) => {
        entry.cancelled = true;
        await entry.adapter.cancel(entry.runId);
      }),
    );
  }

  updateConfig(next: TriadConfig): TriadConfig {
    const parsed = TriadConfigSchema.parse(next);
    this.onConfigUpdated?.(parsed);
    this.config = parsed;
    return this.config;
  }

  /**
   * Replaces the adapter registry, for example after providers are added or edited in
   * Settings. Cached probe results for providers that no longer exist are removed, and
   * results for changed providers are discarded so they are probed again.
   */
  setAdapters(
    next: ReadonlyMap<ProviderId, AdapterPort>,
    changedProviderIds: readonly string[] = [],
  ): void {
    this.adapters = next;
    const changed = new Set(changedProviderIds);
    this.repo.pruneCapabilities([...next.keys()].filter((id) => !changed.has(id)));
  }

  reconcileOnStartup(): ReconcileReport {
    const report = this.repo.reconcileInterruptedRuns(this.isProcessAlive);
    this.repo.pruneEphemeralEvents(this.config.limits.logRetentionDays);
    for (const missionId of report.affectedMissions) {
      const recent = this.repo.listEvents(missionId, 0, 50);
      const last = recent[recent.length - 1];
      if (last) this.eventBus.publish(last);
    }
    return report;
  }

  async backupDatabase(customDir?: string): Promise<{ path: string; createdAt: string }> {
    const dir = customDir ?? this.backupDir;
    if (!dir) {
      throw new OrchestratorError('BACKUP_DIR_UNCONFIGURED', 'Backup directory is not configured.');
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = resolve(dir, `triad-backup-${stamp}-${randomUUID().slice(0, 8)}.db`);
    await this.repo.backupTo(dest);
    return { path: dest, createdAt: new Date().toISOString() };
  }

  pruneOldLogs(retentionDays?: number): { prunedCount: number } {
    const days = retentionDays ?? this.config.limits.logRetentionDays;
    return { prunedCount: this.repo.pruneEphemeralEvents(days) };
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  async openProject(repoPath: string): Promise<Project> {
    const folder = resolve(repoPath);
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorError('INVALID_PROJECT_PATH', `Choose an existing folder: ${folder}`);
    }
    const canonical = realpathSync.native(folder);
    const info = await this.inspectProjectRepository(canonical);
    return this.repo.upsertProject({
      id: randomUUID(),
      name: info?.name ?? (basename(canonical) || canonical),
      repoPath: info?.rootPath ?? canonical,
      defaultBranch: info?.defaultBranch ?? '',
    });
  }

  private async inspectProjectRepository(path: string) {
    try {
      const info = await this.git.inspectRepository(path);
      return relative(info.rootPath, path) === '' ? info : null;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        ['NOT_A_GIT_REPO', 'EMPTY_GIT_REPO', 'GIT_SPAWN_ERROR'].includes(String(error.code))
      ) {
        return null;
      }
      throw error;
    }
  }

  async initializeProject(path: string): Promise<Project> {
    if (!this.git.initializeRepository)
      throw new OrchestratorError('INIT_UNAVAILABLE', 'Project creation is unavailable.');
    await this.git.initializeRepository(path);
    return this.openProject(path);
  }

  listProjects(): Project[] {
    return this.repo.listProjects();
  }

  deleteProjectData(projectId: string): boolean {
    if (
      this.repo
        .listMissions(projectId)
        .some(({ status }) => ['planning', 'executing', 'reviewing', 'paused'].includes(status))
    ) {
      throw new OrchestratorError(
        'PROJECT_HAS_ACTIVE_MISSIONS',
        'Finish or cancel active missions before deleting project records.',
      );
    }
    return this.repo.deleteProjectData(projectId);
  }

  // ── Providers ─────────────────────────────────────────────────────────────

  async probeProviders(): Promise<CapabilityReport[]> {
    const adapters = [...this.adapters.values()];
    const reports = await Promise.all(adapters.map((adapter) => adapter.probe()));
    this.repo.pruneCapabilities([...this.adapters.keys()]);
    const current = reports.filter(
      (report, index) => this.adapters.get(report.provider) === adapters[index],
    );
    for (const report of current) this.repo.saveCapability(report);
    return current;
  }

  async probeProvider(providerId: ProviderId): Promise<void> {
    const adapter = this.adapters.get(providerId);
    if (!adapter) return;
    const report = await adapter.probe();
    if (this.adapters.get(providerId) === adapter) this.repo.saveCapability(report);
  }

  /**
   * Sends a short read-only prompt to one provider. A probe only proves the CLI or endpoint
   * exists; this proves the account, key, and model can actually answer. The cached status is
   * updated so the scheduler skips providers that cannot answer.
   */
  async testProvider(providerId: string): Promise<ProviderTestResult> {
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new OrchestratorError(
        'PROVIDER_NOT_FOUND',
        `Provider "${providerId}" is not configured or is disabled.`,
      );
    }
    const checkedAt = new Date().toISOString();
    if (adapter.kind === 'mock') {
      const report = await adapter.probe();
      this.repo.saveCapability(report);
      return {
        provider: providerId,
        ok: true,
        errorClass: null,
        durationMs: 0,
        message: 'The offline mock worker is ready.',
        checkedAt,
      };
    }

    const dir = mkdtempSync(join(tmpdir(), 'triad-provider-test-'));
    const startedAt = Date.now();
    try {
      const task = AgentTaskSchema.parse({
        taskId: 'provider-test',
        missionId: 'provider-test',
        planRevision: 1,
        objective: 'Connectivity check',
        acceptanceCriteria: ['Reply with the requested marker'],
        worktreePath: dir,
        baseSha: '0'.repeat(40),
        contextPacketHash: sha256(`provider-test:${providerId}`),
        timeoutSeconds: 180,
      });
      const handle = await adapter.start(
        {
          runId: randomUUID(),
          task,
          prompt: 'This is a connectivity check. Reply with exactly TRIAD_OK and nothing else.',
          readOnly: true,
        },
        () => undefined,
      );
      const outcome = await handle.done;
      const durationMs = Date.now() - startedAt;
      const ok = outcome.status === 'succeeded' && outcome.finalText.trim() === 'TRIAD_OK';
      let message: string;
      let errorClass: FailureClass | null = null;
      if (ok) {
        message = `Answered in ${(durationMs / 1000).toFixed(1)}s.`;
      } else if (outcome.status === 'succeeded') {
        errorClass = 'invalid_output';
        message = `Expected exactly TRIAD_OK, received "${sanitizeStreamText(outcome.finalText, 160)}"`;
      } else {
        errorClass = outcome.errorClass ?? 'internal_error';
        message = sanitizeStreamText(outcome.stderrSummary || `Run ${outcome.status}.`, 500);
      }
      this.recordProviderHealth(providerId, ok ? null : errorClass, message);
      return { provider: providerId, ok, errorClass, durationMs, message, checkedAt };
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Never mask connectivity test result on transient Windows file locks.
      }
    }
  }

  /**
   * Updates the cached capability after a live run. Failures that will repeat on every run
   * (sign-in, missing model, missing binary) mark the provider unusable until it is probed
   * or tested again; a success marks it available.
   */
  private recordProviderHealth(
    providerId: string,
    errorClass: FailureClass | null,
    message: string,
  ): void {
    const cached = this.repo.listCapabilities().find((c) => c.provider === providerId);
    if (!cached) return;
    const status =
      errorClass === null
        ? 'available'
        : errorClass === 'auth_required'
          ? 'auth_required'
          : errorClass === 'model_unavailable'
            ? 'not_configured'
            : errorClass === 'binary_missing'
              ? 'binary_missing'
              : null;
    if (status === null) return;
    this.repo.saveCapability({
      ...cached,
      status,
      message: errorClass === null ? `Test passed. ${message}` : message,
      checkedAt: new Date().toISOString(),
    });
  }

  /** Live, enabled, non-mock adapters whose last probe or test succeeded, in config order. */
  private usableLiveAdapters(): AdapterPort[] {
    const caps = new Map(this.repo.listCapabilities().map((c) => [c.provider, c]));
    const usable: AdapterPort[] = [];
    for (const provider of this.config.providers) {
      if (!provider.enabled) continue;
      const adapter = this.adapters.get(provider.id);
      if (!adapter || adapter.kind === 'mock' || adapter.id === 'mock') continue;
      if (caps.get(provider.id)?.status === 'available') usable.push(adapter);
    }
    return usable;
  }

  private get usesMockExecution(): boolean {
    return this.preferMockExecution || this.config.executionMode === 'mock';
  }

  /** Probes providers once when live mode has no cached results yet. */
  private async ensureProvidersProbed(): Promise<void> {
    if (this.usesMockExecution) return;
    const cached = new Set(this.repo.listCapabilities().map((c) => c.provider));
    const unprobed = [...this.adapters.keys()].some((id) => id !== 'mock' && !cached.has(id));
    if (unprobed) await this.probeProviders();
  }

  listCachedCapabilities(): CapabilityReport[] {
    return this.repo.listCapabilities();
  }

  // ── Missions & Planning ───────────────────────────────────────────────────

  createMission(projectId: string, prompt: string, providers?: MissionProviders): Mission {
    const project = this.repo.getProject(projectId);
    if (!project) {
      throw new OrchestratorError('PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    if (providers) {
      providers = MissionProvidersSchema.parse(providers);
      this.requireMissionProfiles(providers);
    }
    const mission = this.repo.createMission({
      id: randomUUID(),
      projectId,
      prompt: prompt.trim(),
      providers,
    });
    this.repo.createContextRecord({
      id: randomUUID(),
      projectId,
      missionId: mission.id,
      taskId: null,
      kind: 'requirement',
      title: 'Mission Objective',
      bodyOrPath: mission.prompt,
      sha256: sha256(mission.prompt),
      sourceEventId: null,
      sourceCommit: null,
      revision: 1,
      verificationStatus: 'verified',
      confidence: 1,
    });
    return mission;
  }

  listMissions(projectId: string): Mission[] {
    return this.repo.listMissions(projectId);
  }

  getMission(missionId: string): MissionDetail {
    const detail = this.repo.getMissionDetail(missionId);
    if (!detail) {
      throw new OrchestratorError('MISSION_NOT_FOUND', `Mission not found: ${missionId}`);
    }
    return detail;
  }

  async planMission(missionId: string, customPlan?: Plan): Promise<PlanRecord> {
    if (this.planningMissions.has(missionId)) {
      throw new OrchestratorError(
        'PLANNING_IN_PROGRESS',
        'A plan is already being generated for this mission.',
        true,
      );
    }
    this.planningMissions.add(missionId);
    let previousStatus: Mission['status'] | null = null;
    try {
      const mission = this.repo.getMission(missionId);
      if (!mission) {
        throw new OrchestratorError('MISSION_NOT_FOUND', `Mission not found: ${missionId}`);
      }

      if (
        this.repo.listTasks(missionId).length > 0 ||
        !['draft', 'planning', 'awaiting_approval', 'paused', 'failed'].includes(mission.status)
      ) {
        throw new OrchestratorError(
          'PLAN_LOCKED',
          'This mission already has an approved execution plan.',
        );
      }
      if (mission.providers) {
        await this.ensureProvidersProbed();
        this.requireMissionProfiles(mission.providers, true);
      }
      const existingPlans = this.repo.listPlans(missionId);
      const maxRounds = Math.max(1, this.config.limits.maxCritiqueRounds + 1);
      if (!customPlan && existingPlans.length >= maxRounds) {
        throw new OrchestratorError(
          'MAX_CRITIQUE_ROUNDS_REACHED',
          `Reached maximum automated plan/critique revisions (${maxRounds}). Approve the current revision or record a human decision.`,
        );
      }

      const nextRevision = (existingPlans[0]?.revision ?? 0) + 1;
      let validatedCustomPlan: Plan | null = null;
      if (customPlan) {
        const parsedPlan = PlanSchema.safeParse({
          ...customPlan,
          missionId,
          revision: nextRevision,
        });
        if (!parsedPlan.success) {
          throw new OrchestratorError(
            'INVALID_PLAN',
            `Custom plan failed schema validation: ${parsedPlan.error.message}`,
          );
        }
        try {
          validateTaskDag(parsedPlan.data.tasks);
        } catch (err) {
          throw new OrchestratorError(
            'INVALID_PLAN',
            `Custom plan DAG is invalid: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        validatedCustomPlan = parsedPlan.data;
      }

      if (
        mission.status === 'draft' ||
        mission.status === 'awaiting_approval' ||
        mission.status === 'paused' ||
        mission.status === 'failed'
      ) {
        previousStatus = mission.status;
        const t = this.repo.transitionMission(missionId, 'planning', 'orchestrator');
        this.eventBus.publish(t.event);
      }

      await this.ensureProvidersProbed();
      const liveAdapters = mission.providers
        ? this.requireMissionProfiles(mission.providers, true)
        : this.usesMockExecution
          ? []
          : this.usableLiveAdapters();
      const availableProviders = mission.providers?.workerIds ?? liveAdapters.map((a) => a.id);

      const project = this.repo.getProject(mission.projectId);
      let plan: Plan | null = validatedCustomPlan;
      let critiques = null;

      // With at least one live provider, plan and critique with real models. Critics use other
      // providers when more than one is available; a single provider plays every role.
      if (!plan && liveAdapters.length > 0 && project) {
        const plannerAdapter = liveAdapters[0];
        if (plannerAdapter) {
          try {
            const repoInfo = await this.inspectProjectRepository(project.repoPath);
            const baseSha = repoInfo?.headSha ?? '0'.repeat(40);
            plan = await tryGenerateLivePlan({
              adapter: plannerAdapter,
              repoPath: project.repoPath,
              baseSha,
              missionId,
              prompt: mission.prompt,
              revision: nextRevision,
              availableProviders,
              minimumTasks: mission.providers
                ? Math.min(mission.providers.workerIds.length, 2)
                : undefined,
            });
            if (!plan) {
              const fb = this.repo.appendEvent(missionId, 'planner.fallback', plannerAdapter.id, {
                reason:
                  'The live planner did not return a valid plan, so the built-in planner was used.',
              });
              this.eventBus.publish(fb);
            } else {
              const criticA = liveAdapters[1] ?? liveAdapters[0];
              const criticB = liveAdapters[2] ?? liveAdapters[liveAdapters.length - 1];
              if (criticA && criticB) {
                const [c1, c2] = await Promise.all([
                  tryRunLiveCritique({
                    adapter: criticA,
                    criticId: 'critic-security-architecture',
                    focus: 'architecture, security, and contract dependencies',
                    repoPath: project.repoPath,
                    baseSha,
                    plan,
                  }),
                  tryRunLiveCritique({
                    adapter: criticB,
                    criticId: 'critic-integration-testability',
                    focus: 'integration conflicts, edge cases, and acceptance testability',
                    repoPath: project.repoPath,
                    baseSha,
                    plan,
                  }),
                ]);
                if (c1 && c2) {
                  critiques = [c1, c2];
                }
              }
            }
          } catch (err) {
            const fb = this.repo.appendEvent(missionId, 'planner.fallback', plannerAdapter.id, {
              reason: sanitizeStreamText(
                err instanceof Error ? err.message : 'Live planner failed; using built-in planner.',
                500,
              ),
            });
            this.eventBus.publish(fb);
          }
        }
      }

      if (!plan) {
        plan = buildStructuredPlan(missionId, mission.prompt, nextRevision, availableProviders);
      }
      if (mission.providers) {
        const { workerIds, allocation } = mission.providers;
        const load = new Map(workerIds.map((id) => [id, 0]));
        plan = {
          ...plan,
          tasks: plan.tasks.map((task) => {
            const preferred = task.providerPreference;
            const leastBusy = workerIds.reduce((best, id) =>
              (load.get(id) ?? 0) < (load.get(best) ?? 0) ? id : best,
            );
            const worker =
              allocation === 'planner' &&
              preferred &&
              load.has(preferred) &&
              (load.get(preferred) ?? 0) === (load.get(leastBusy) ?? 0)
                ? preferred
                : leastBusy;
            load.set(worker, (load.get(worker) ?? 0) + 1);
            return { ...task, providerPreference: worker };
          }),
        };
      }
      if (!critiques) {
        critiques = runIndependentCritiques(plan);
      }
      const markdown = formatPlanMarkdown(plan, critiques);

      // Supersede prior draft/critiqued plans only once the new plan is ready to persist.
      for (const oldPlan of existingPlans) {
        if (oldPlan.status === 'draft' || oldPlan.status === 'critiqued') {
          this.repo.updatePlanStatus(oldPlan.id, 'superseded');
        }
      }

      const saved = this.repo.savePlan({
        id: randomUUID(),
        missionId,
        revision: nextRevision,
        markdown,
        planJson: plan,
        critiques,
        status: 'critiqued',
      });

      // Only the current draft should appear in the human approval queue.
      for (const approval of this.repo.listApprovals(missionId)) {
        if (approval.action === 'approve_plan' && approval.status === 'pending') {
          this.repo.resolveApproval(approval.id, 'superseded', 'orchestrator');
        }
      }
      const awaitTransition = this.repo.transitionMission(
        missionId,
        'awaiting_approval',
        'planner',
        {
          planRevision: nextRevision,
          critiqueCount: critiques.length,
        },
      );
      this.eventBus.publish(awaitTransition.event);

      this.repo.createApproval({
        id: randomUUID(),
        missionId,
        taskId: null,
        action: 'approve_plan',
        status: 'pending',
        actor: null,
        evidence: {
          planId: saved.id,
          revision: nextRevision,
          taskCount: plan.tasks.length,
        },
      });

      previousStatus = null;
      return saved;
    } finally {
      this.planningMissions.delete(missionId);
      if (previousStatus !== null) {
        try {
          const current = this.repo.getMission(missionId);
          if (current?.status === 'planning') {
            const restored = this.repo.transitionMission(
              missionId,
              previousStatus,
              'orchestrator',
              {
                reason: 'Restored status after planning error.',
              },
            );
            this.eventBus.publish(restored.event);
          }
        } catch {
          // Best-effort status restore
        }
      }
    }
  }

  approvePlan(
    missionId: string,
    revision: number,
    actor = 'user',
    assignments?: Record<string, string>,
  ): ApprovalRecord {
    const mission = this.repo.getMission(missionId);
    if (!mission) {
      throw new OrchestratorError('MISSION_NOT_FOUND', `Mission not found: ${missionId}`);
    }
    let planRecord = this.repo.getPlan(missionId, revision);
    if (!planRecord) {
      throw new OrchestratorError(
        'PLAN_NOT_FOUND',
        `Plan revision ${revision} not found for mission ${missionId}`,
      );
    }

    const latestPlan = this.repo.listPlans(missionId)[0];
    if (latestPlan && latestPlan.revision !== revision) {
      throw new OrchestratorError(
        'STALE_PLAN_REVISION',
        `Cannot approve stale plan revision v${revision}; latest is v${latestPlan.revision}.`,
      );
    }

    const hasAssignments = Boolean(assignments && Object.keys(assignments).length);
    if (!hasAssignments && planRecord.status === 'approved') {
      const existingApproval = this.repo
        .listApprovals(missionId)
        .find((a) => a.action === 'approve_plan' && a.status === 'approved');
      if (existingApproval) return existingApproval;
    }
    if (mission.status !== 'awaiting_approval' || planRecord.status !== 'critiqued') {
      throw new OrchestratorError(
        'PLAN_LOCKED',
        hasAssignments
          ? 'Only draft team assignments can be changed.'
          : `Plan revision v${revision} cannot be approved while mission is "${mission.status}".`,
      );
    }

    if (hasAssignments && assignments) {
      if (!mission.providers) {
        throw new OrchestratorError('PLAN_LOCKED', 'Only draft team assignments can be changed.');
      }
      const changes = new Map(Object.entries(assignments));
      const workerIds = mission.providers.workerIds;
      const taskIds = new Set(planRecord.planJson.tasks.map(({ id }) => id));
      if (
        [...changes].some(
          ([taskId, provider]) => !taskIds.has(taskId) || !workerIds.includes(provider),
        )
      ) {
        throw new OrchestratorError(
          'INVALID_ASSIGNMENT',
          'Tasks must be assigned to a selected worker.',
        );
      }
      const planJson = {
        ...planRecord.planJson,
        tasks: planRecord.planJson.tasks.map((task) => ({
          ...task,
          providerPreference: changes.get(task.id) ?? task.providerPreference,
        })),
      };
      planRecord = this.repo.updatePlanStatus(planRecord.id, 'approved', undefined, {
        planJson,
        markdown: formatPlanMarkdown(planJson, planRecord.critiques),
      });
    } else {
      this.repo.updatePlanStatus(planRecord.id, 'approved');
    }

    const pending = this.repo
      .listApprovals(missionId)
      .find(
        (a) =>
          a.action === 'approve_plan' &&
          a.status === 'pending' &&
          a.evidence.planId === planRecord.id,
      );

    const approval = pending
      ? this.repo.resolveApproval(pending.id, 'approved', actor)
      : this.repo.createApproval({
          id: randomUUID(),
          missionId,
          taskId: null,
          action: 'approve_plan',
          status: 'approved',
          actor,
          evidence: { planId: planRecord.id, revision },
        });

    const existingTasks = this.repo.listTasks(missionId);
    if (existingTasks.length === 0) {
      this.repo.createTasksForMission(
        missionId,
        planRecord.planJson.tasks.map((t, index) => ({
          id: `${missionId}-${t.id}`,
          missionId,
          title: t.title,
          objective: t.objective,
          acceptanceCriteria: t.acceptanceCriteria,
          fileOwnershipHints: t.fileOwnershipHints ?? [],
          status: t.dependencies.length === 0 ? 'ready' : 'backlog',
          priority: Math.max(1, 100 - index * 5),
          providerPreference: t.providerPreference ?? 'auto',
          dependencies: t.dependencies.map((d) => `${missionId}-${d}`),
        })),
      );
    }

    const event = this.repo.appendEvent(missionId, 'plan.approved', actor, {
      revision,
      approvalId: approval.id,
    });
    this.eventBus.publish(event);

    this.repo.createContextRecord({
      id: randomUUID(),
      projectId: mission.projectId,
      missionId,
      taskId: null,
      kind: 'contract',
      title: `Approved Plan v${revision}`,
      bodyOrPath: planRecord.markdown,
      sha256: sha256(planRecord.markdown),
      sourceEventId: event.id,
      sourceCommit: null,
      revision,
      verificationStatus: 'verified',
      confidence: 1,
    });

    return approval;
  }

  async startMission(missionId: string, idempotencyKey: string): Promise<Mission> {
    const mission = this.repo.getMission(missionId);
    if (!mission) {
      throw new OrchestratorError('MISSION_NOT_FOUND', `Mission not found: ${missionId}`);
    }
    if (mission.status === 'executing') return mission;
    if (this.hasStartIdempotencyKey(missionId, idempotencyKey)) {
      return mission;
    }

    const approvedPlan = this.repo.listPlans(missionId).find((p) => p.status === 'approved');
    if (!approvedPlan) {
      throw new OrchestratorError(
        'PLAN_APPROVAL_REQUIRED',
        'Human approval of the mission plan is required before execution can start.',
      );
    }

    const project = this.repo.getProject(mission.projectId);
    const repoInfo = project && (await this.inspectProjectRepository(project.repoPath));
    if (!project || !repoInfo) {
      throw new OrchestratorError(
        'GIT_WORKTREE_REQUIRED',
        'Executing this plan requires a Git repository with an initial commit in the project folder.',
      );
    }
    if (!project.defaultBranch) {
      this.repo.upsertProject({ ...project, defaultBranch: repoInfo.defaultBranch });
    }

    await this.ensureProvidersProbed();
    if (mission.providers) this.requireMissionProfiles(mission.providers, true);
    else this.selectAdapter('auto');
    const current = this.repo.getMission(missionId);
    if (
      !current ||
      current.status === 'executing' ||
      this.hasStartIdempotencyKey(missionId, idempotencyKey)
    ) {
      return current ?? mission;
    }
    const res = this.repo.transitionMission(
      missionId,
      'executing',
      'user',
      { idempotencyKey },
      approvedPlan.revision,
    );
    this.eventBus.publish(res.event);

    void this.dispatchReadyTasks(missionId).catch(() => undefined);

    return res.mission;
  }

  private hasStartIdempotencyKey(missionId: string, idempotencyKey: string): boolean {
    const pageSize = 2000;
    for (let since = 0; ;) {
      const page = this.repo.listEvents(missionId, since, pageSize);
      for (const evt of page) {
        if (
          evt.type === 'mission.status_changed' &&
          evt.payload.to === 'executing' &&
          evt.payload.idempotencyKey === idempotencyKey
        ) {
          return true;
        }
      }
      const last = page.at(-1);
      if (!last || page.length < pageSize) return false;
      since = last.sequence;
    }
  }

  async pauseMission(missionId: string): Promise<Mission> {
    this.requireIdleIntegration(missionId);
    const res = this.repo.transitionMission(missionId, 'paused', 'user');
    this.eventBus.publish(res.event);
    for (const task of this.repo.listTasks(missionId)) {
      if (task.status === 'leased') {
        const released = this.repo.transitionTask(task.id, 'ready', 'orchestrator', {
          reason: 'Released lease when mission was paused.',
        });
        this.eventBus.publish(released.event);
      }
    }
    return res.mission;
  }

  async cancelMission(missionId: string): Promise<Mission> {
    this.requireIdleIntegration(missionId);
    const res = this.repo.transitionMission(missionId, 'cancelled', 'user');
    this.eventBus.publish(res.event);
    await this.cancelActiveRunsForMission(missionId);
    for (const task of this.repo.listTasks(missionId)) {
      if (task.status !== 'done' && task.status !== 'cancelled') {
        const t = this.repo.transitionTask(task.id, 'cancelled', 'user', {
          reason: 'Mission cancelled',
        });
        this.eventBus.publish(t.event);
      }
    }
    return res.mission;
  }

  // ── Task Controls ─────────────────────────────────────────────────────────

  async retryTask(taskId: string): Promise<TaskRecord> {
    const task = this.repo.getTask(taskId);
    if (!task) {
      throw new OrchestratorError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
    }
    if (task.status !== 'failed' && task.status !== 'blocked') {
      throw new OrchestratorError(
        'TASK_NOT_RETRYABLE',
        `Task ${taskId} is in state "${task.status}" and cannot be retried.`,
      );
    }

    const attempts = this.repo.listTaskAttempts(taskId);
    const mission = this.repo.getMission(task.missionId);
    const latestAttempt = attempts.at(-1);
    if (
      task.status === 'blocked' &&
      mission?.providers?.reviewerId &&
      latestAttempt?.status === 'succeeded'
    ) {
      const pending = await this.retryPendingReview(mission, task, latestAttempt);
      if (pending) return pending;
      if (this.repo.getTask(task.id)?.status !== 'blocked') {
        throw new OrchestratorError(
          'TASK_NOT_RETRYABLE',
          'This task changed while checking its review.',
        );
      }
    }
    const maxAttempts = this.config.limits.maxFixAttempts + 1;
    if (attempts.length >= maxAttempts) {
      throw new OrchestratorError(
        'MAX_FIX_ATTEMPTS_REACHED',
        `Task ${taskId} reached the configured cap of ${maxAttempts} attempt(s). Raise maxFixAttempts in Settings or intervene manually.`,
      );
    }

    const res = this.repo.transitionTask(taskId, 'ready', 'user', {
      reason: 'Manual retry',
      attemptNumberNext: attempts.length + 1,
    });
    this.eventBus.publish(res.event);

    if (mission && mission.status === 'executing') {
      void this.dispatchReadyTasks(mission.id).catch(() => undefined);
    }
    return res.task;
  }

  async cancelTask(taskId: string): Promise<TaskRecord> {
    const task = this.repo.getTask(taskId);
    if (!task) {
      throw new OrchestratorError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
    }
    this.requireIdleIntegration(task.missionId);
    const active = this.activeRunByTask.get(taskId);
    if (active) {
      active.cancelled = true;
      await active.adapter.cancel(active.runId);
    }
    const current = this.repo.getTask(taskId);
    if (current && current.status !== 'cancelled' && current.status !== 'done') {
      const res = this.repo.transitionTask(taskId, 'cancelled', 'user');
      this.eventBus.publish(res.event);
      return res.task;
    }
    return current ?? task;
  }

  // ── Approvals & Decisions (Anti-drift Revision Invalidation) ──────────────

  resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
    actor = 'user',
  ): ApprovalRecord {
    const approval = this.repo.getApproval(approvalId);
    if (approval?.action === 'merge_to_target') {
      this.requireIdleIntegration(approval.missionId);
    }
    const resolved = this.repo.resolveApproval(approvalId, decision, actor);
    const latest = this.getMission(resolved.missionId).recentEvents.at(-1);
    if (latest) this.eventBus.publish(latest);
    return resolved;
  }

  recordDecision(input: {
    missionId: string;
    key: string;
    question: string;
    choice: string;
    rationale: string;
    approver?: string;
  }): DecisionRecord {
    this.requireIdleIntegration(input.missionId);
    const mission = this.repo.getMission(input.missionId);
    if (!mission) {
      throw new OrchestratorError('MISSION_NOT_FOUND', `Mission not found: ${input.missionId}`);
    }

    const existing = this.repo.listDecisions(input.missionId).filter((d) => d.key === input.key);
    const nextRevision = (existing[0]?.revision ?? 0) + 1;

    const decision = this.repo.createDecision({
      id: randomUUID(),
      missionId: input.missionId,
      key: input.key,
      question: input.question,
      choice: input.choice,
      rationale: input.rationale,
      approver: input.approver ?? 'user',
      revision: nextRevision,
    });

    const priorCtx = this.repo
      .listContextRecords(input.missionId, 'decision', false)
      .find((c) => c.title === `ADR: ${input.key}`);

    const body = `Question: ${input.question}\nChoice: ${input.choice}\nRationale: ${input.rationale}`;
    this.repo.createContextRecord({
      id: randomUUID(),
      projectId: mission.projectId,
      missionId: input.missionId,
      taskId: null,
      kind: 'decision',
      title: `ADR: ${input.key}`,
      bodyOrPath: body,
      sha256: sha256(body),
      sourceEventId: null,
      sourceCommit: null,
      revision: nextRevision,
      verificationStatus: 'verified',
      confidence: 1,
      supersedesId: priorCtx?.id ?? null,
    });

    const allDecisions = this.repo.listDecisions(input.missionId);
    const project = this.repo.getProject(mission.projectId);
    for (const task of this.repo.listTasks(input.missionId)) {
      if (!project || !['leased', 'review', 'integration', 'running'].includes(task.status))
        continue;
      const packet = this.loadContextSnapshot(project, task.id);
      if (!packet) continue;
      const staleness = checkPacketStaleness(packet, mission.approvedPlanRevision, allDecisions);
      if (staleness.stale) {
        const activeRun = this.activeRunByTask.get(task.id);
        if (activeRun) {
          activeRun.cancelled = true;
          void activeRun.adapter.cancel(activeRun.runId).catch(() => undefined);
        }
        const blocked = this.repo.transitionTask(task.id, 'blocked', 'orchestrator', {
          reason: `Stale context detected after ADR "${input.key}" v${nextRevision}: ${staleness.reasons.join(' ')}`,
          staleContext: true,
        });
        this.eventBus.publish(blocked.event);
      }
    }

    return decision;
  }

  listContext(missionId: string, kind?: ContextRecordKind): StoredContextRecord[] {
    return this.repo.listContextRecords(missionId, kind, true);
  }

  // ── Integration & Merge Gate ──────────────────────────────────────────────

  async previewIntegration(taskId: string): Promise<MergePreview> {
    const { project, task, mission } = this.requireTaskWithProject(taskId);
    if (mission.providers && task.status !== 'integration') {
      throw new OrchestratorError(
        'TASK_NOT_INTEGRATABLE',
        'The task needs a successful review before merge preview.',
      );
    }
    if (!task.branch || !task.baseSha) {
      throw new OrchestratorError(
        'TASK_NO_WORKTREE',
        `Task ${taskId} does not have a committed worktree branch.`,
      );
    }
    return this.git.previewMerge({
      repoPath: project.repoPath,
      taskId: task.id,
      taskBranch: task.branch,
      baseSha: task.baseSha,
      targetBranch: project.defaultBranch,
    });
  }

  async approveIntegration(
    taskId: string,
    expectedBaseSha: string,
    actor = 'user',
    expectedTaskSha?: string,
  ): Promise<MergeResult> {
    const { mission } = this.requireTaskWithProject(taskId);
    this.requireIdleIntegration(mission.id);
    this.integratingMissions.add(mission.id);
    try {
      return await this.integrateReviewedTask(taskId, expectedBaseSha, actor, expectedTaskSha);
    } finally {
      this.integratingMissions.delete(mission.id);
    }
  }

  private requireIdleIntegration(missionId: string): void {
    if (this.integratingMissions.has(missionId)) {
      throw new OrchestratorError(
        'INTEGRATION_IN_PROGRESS',
        'Wait for the current integration to finish.',
      );
    }
  }

  private async integrateReviewedTask(
    taskId: string,
    expectedBaseSha: string,
    actor: string,
    expectedTaskSha?: string,
  ): Promise<MergeResult> {
    const { project, mission, task } = this.requireTaskWithProject(taskId);

    if (task.status !== 'integration') {
      throw new OrchestratorError(
        'TASK_NOT_INTEGRATABLE',
        `Task ${taskId} is "${task.status}" and cannot be integrated until review succeeds.`,
      );
    }
    if (!task.branch || !task.baseSha || !task.worktreePath) {
      throw new OrchestratorError('TASK_NO_WORKTREE', `Task ${taskId} has no branch/worktree.`);
    }

    const context = this.loadContextSnapshot(project, task.id);
    const staleness = context
      ? checkPacketStaleness(
          context,
          mission.approvedPlanRevision,
          this.repo.listDecisions(mission.id),
        )
      : { stale: true, reasons: ['The original context packet is unavailable.'] };
    if (staleness.stale) {
      const blocked = this.repo.transitionTask(task.id, 'blocked', 'integrator', {
        staleContext: true,
        reason: staleness.reasons.join(' '),
      });
      this.eventBus.publish(blocked.event);
      throw new OrchestratorError(
        'STALE_TASK_OUTPUT',
        `${staleness.reasons.join(' ')} Retry the task.`,
      );
    }

    const reviewApproval = this.repo
      .listApprovals(mission.id)
      .find((a) => a.action === 'merge_to_target' && a.taskId === task.id);
    const reviewedSha = reviewApproval?.evidence.headSha ?? reviewApproval?.evidence.taskHeadSha;
    if (
      typeof reviewedSha !== 'string' ||
      reviewApproval?.status === 'rejected' ||
      (mission.providers?.reviewerId &&
        !this.hasRequiredReview(mission.providers, task, reviewApproval))
    ) {
      throw new OrchestratorError(
        'MERGE_REVIEW_REQUIRED',
        'A current, accepted review is required.',
      );
    }
    const inspection = await this.git.inspectWorktree({
      worktreePath: task.worktreePath,
      baseSha: task.baseSha,
    });
    if (!inspection.hasNewCommit) {
      throw new OrchestratorError(
        'NO_COMMIT_FOUND',
        `Task ${task.id} has no commit ahead of base ${task.baseSha.slice(0, 8)}.`,
      );
    }

    if (
      inspection.headSha !== reviewedSha ||
      (mission.providers && inspection.uncommittedFiles.length > 0)
    ) {
      const blocked = this.repo.transitionTask(task.id, 'blocked', 'integrator', {
        reason: 'Task HEAD changed or the worktree became dirty after review.',
      });
      this.eventBus.publish(blocked.event);
      throw new OrchestratorError(
        'TASK_HEAD_CHANGED',
        'Task HEAD changed after review. Retry the task.',
      );
    }
    if ((mission.providers || expectedTaskSha) && inspection.headSha !== expectedTaskSha) {
      throw new OrchestratorError(
        'STALE_TASK_PREVIEW',
        'Preview and approve the reviewed task commit before merging.',
      );
    }
    if (this.repo.getTask(taskId)?.status !== 'integration') {
      throw new OrchestratorError(
        'TASK_NOT_INTEGRATABLE',
        'Task changed while checking the review.',
      );
    }

    const outcome = await this.git.integrateTaskBranch({
      repoPath: project.repoPath,
      taskBranch: task.branch,
      targetBranch: project.defaultBranch,
      expectedTargetSha: expectedBaseSha,
      expectedTaskSha: reviewedSha,
      runVerification: this.runIntegrationVerification,
    });

    const attempt = this.repo.createMergeAttempt({
      id: randomUUID(),
      taskId: task.id,
      integrationShaBefore: outcome.integrationShaBefore,
      taskSha: outcome.taskSha,
      status: outcome.status,
      conflictFiles: outcome.conflictFiles,
      testResult: outcome.testResult,
      integrationShaAfter: outcome.integrationShaAfter,
    });

    if (!outcome.merged && outcome.status !== 'aborted') {
      const blocked = this.repo.transitionTask(task.id, 'blocked', 'integrator', {
        mergeStatus: outcome.status,
        conflictFiles: outcome.conflictFiles,
        message: outcome.message,
      });
      this.eventBus.publish(blocked.event);
    }

    if (!outcome.merged) {
      return {
        attempt,
        merged: false,
        conflictFiles: outcome.conflictFiles,
        newTargetSha: null,
        message: outcome.message,
      };
    }

    // Resolve the merge approval only after the target branch was actually updated.
    if (reviewApproval?.status === 'pending') {
      this.repo.resolveApproval(reviewApproval.id, 'approved', actor);
    }

    const doneTransition = this.repo.transitionTask(task.id, 'done', 'integrator', {
      integratedSha: outcome.integrationShaAfter,
    });
    this.eventBus.publish(doneTransition.event);

    this.repo.createContextRecord({
      id: randomUUID(),
      projectId: project.id,
      missionId: mission.id,
      taskId: task.id,
      kind: 'artifact',
      title: `Integrated ${task.title}`,
      bodyOrPath: `Merged branch ${task.branch} (${outcome.integrationShaAfter?.slice(0, 8) ?? ''}). Changed files: ${inspection.changedFiles.join(', ')}`,
      sha256: sha256(`${task.id}:${outcome.integrationShaAfter ?? ''}`),
      sourceEventId: doneTransition.event.id,
      sourceCommit: outcome.integrationShaAfter,
      revision: 1,
      verificationStatus: 'verified',
      confidence: 1,
    });

    try {
      await this.git.removeWorktree({
        repoPath: project.repoPath,
        worktreePath: task.worktreePath,
      });
    } catch (err) {
      const warn = this.repo.appendEvent(mission.id, 'worktree.cleanup_deferred', 'integrator', {
        taskId: task.id,
        worktreePath: task.worktreePath,
        reason: sanitizeStreamText(err instanceof Error ? err.message : String(err), 400),
      });
      this.eventBus.publish(warn);
    }

    const allTasks = this.repo.listTasks(mission.id);
    const currentMission = this.repo.getMission(mission.id);
    if (allTasks.length > 0 && allTasks.every((t) => t.status === 'done')) {
      if (currentMission?.status === 'executing' || currentMission?.status === 'paused') {
        const rev = this.repo.transitionMission(mission.id, 'reviewing', 'integrator');
        this.eventBus.publish(rev.event);
        const fin = this.repo.transitionMission(mission.id, 'completed', 'integrator');
        this.eventBus.publish(fin.event);
      } else if (currentMission?.status === 'reviewing') {
        const fin = this.repo.transitionMission(mission.id, 'completed', 'integrator');
        this.eventBus.publish(fin.event);
      }
    } else if (currentMission?.status === 'executing') {
      void this.dispatchReadyTasks(mission.id).catch(() => undefined);
    }

    return {
      attempt,
      merged: true,
      conflictFiles: [],
      newTargetSha: outcome.integrationShaAfter,
      message: outcome.message,
    };
  }

  exportMission(missionId: string, format: 'json' | 'md'): ExportLocation {
    const detail = this.getMission(missionId);
    const project = this.repo.getProject(detail.mission.projectId);
    if (!project) {
      throw new OrchestratorError(
        'PROJECT_NOT_FOUND',
        `Project not found for mission ${missionId}`,
      );
    }
    return exportMissionReport({
      project,
      detail,
      format,
      metrics: this.getMissionMetrics(missionId),
    });
  }

  /** Local metrics computed from durable records. */
  getMissionMetrics(missionId: string): MissionMetrics {
    const detail = this.getMission(missionId);
    const packetChars: number[] = [];
    const pageSize = 2000;
    for (let since = 0; ;) {
      const page = this.repo.listEvents(missionId, since, pageSize);
      for (const event of page) {
        const chars = event.payload[CONTEXT_PACKET_CHARS_FIELD];
        if (event.type === 'task.status_changed' && typeof chars === 'number') {
          packetChars.push(chars);
        }
      }
      const last = page.at(-1);
      if (!last || page.length < pageSize) break;
      since = last.sequence;
    }
    return computeMissionMetrics({
      detail,
      contextPacketChars: packetChars,
      capabilities: this.repo.listCapabilities(),
    });
  }

  // ── Internal Scheduler & Execution Loop ───────────────────────────────────

  async dispatchReadyTasks(missionId: string): Promise<void> {
    const mission = this.repo.getMission(missionId);
    if (!mission || mission.status !== 'executing') return;

    const leased = this.repo.leaseNextReadyTasks(
      missionId,
      Math.min(this.config.limits.maxConcurrentRuns, mission.providers?.maxParallel ?? Infinity),
      'scheduler',
      Boolean(mission.providers),
    );

    for (const task of leased) {
      void this.executeLeasedTask(task).catch(() => undefined);
    }
  }

  private persistContentAddressedArtifact(
    repoPath: string,
    taskId: string,
    type: string,
    payload: unknown,
    sourceCommit: string | null,
  ): void {
    const serialized = JSON.stringify(redactPayloadSecrets(payload), null, 2);
    const hash = sha256(serialized);
    const artifactsDir = projectDataPath(repoPath, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const path = projectDataPath(repoPath, 'artifacts', `${hash}.json`);
    try {
      writeFileSync(path, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error && error.code === 'EEXIST') ||
        readFileSync(path, 'utf8') !== serialized
      )
        throw error;
    }

    this.repo.createArtifact({
      id: randomUUID(),
      taskId,
      type,
      path: `.triad/artifacts/${hash}.json`,
      sha256: hash,
      sourceCommit,
    });
  }

  private releaseLeasedTask(taskId: string, reason: string): void {
    const current = this.repo.getTask(taskId);
    if (current?.status === 'leased') {
      const released = this.repo.transitionTask(taskId, 'ready', 'orchestrator', { reason });
      this.eventBus.publish(released.event);
    }
  }

  private async executeLeasedTask(task: TaskRecord): Promise<void> {
    const mission = this.repo.getMission(task.missionId);
    if (!mission || mission.status !== 'executing') {
      this.releaseLeasedTask(task.id, 'Mission is no longer executing.');
      return;
    }
    const project = this.repo.getProject(mission.projectId);
    if (!project) {
      this.releaseLeasedTask(task.id, 'Project record missing.');
      return;
    }
    const plan =
      this.repo.getPlan(mission.id, mission.approvedPlanRevision) ??
      this.repo.listPlans(mission.id)[0];
    if (!plan) {
      this.releaseLeasedTask(task.id, 'Approved plan missing.');
      return;
    }

    let createdWorktreePath: string | null = null;
    let activeAttemptId: string | null = null;
    try {
      let branch = task.branch;
      let worktreePath = task.worktreePath;
      let baseSha = task.baseSha;

      if (!worktreePath || !branch || !baseSha) {
        const repoInfo = await this.git.inspectRepository(project.repoPath);
        const created = await this.git.createWorktree({
          repoPath: project.repoPath,
          missionId: mission.id,
          taskId: task.id,
          baseSha: repoInfo.headSha,
        });
        createdWorktreePath = created.worktreePath;
        branch = created.branch;
        worktreePath = created.worktreePath;
        baseSha = created.baseSha;
        this.repo.updateTaskWorktree(task.id, branch, worktreePath, baseSha);
        createdWorktreePath = null;
      }

      const packet = buildContextPacket({
        repo: this.repo,
        projectId: project.id,
        repoRootPath: project.repoPath,
        missionId: mission.id,
        plan,
        task,
        decisions: this.repo.listDecisions(mission.id),
        maxChars: this.config.limits.maxContextChars,
      });
      // Persist the context packet manifest as a content-addressed artifact.
      this.persistContentAddressedArtifact(
        project.repoPath,
        task.id,
        'context_packet',
        {
          packetHash: packet.packetHash,
          missionId: packet.missionId,
          taskId: packet.taskId,
          planRevision: packet.planRevision,
          decisionWatermark: packet.decisionWatermark,
          charCount: packet.charCount,
          maxChars: packet.maxChars,
          includedIds: packet.included.map((i) => i.id),
          omittedRefs: packet.omittedRefs,
          createdAt: packet.createdAt,
        },
        baseSha,
      );

      const adapter = mission.providers
        ? this.selectMissionWorker(mission.providers, task.providerPreference)
        : this.selectAdapter(task.providerPreference);
      const priorAttempts = this.repo.listTaskAttempts(task.id);
      const previousAttempt = priorAttempts.at(-1);
      const previousVerdict =
        mission.providers && previousAttempt
          ? this.readLiveReviewVerdict(project, task.id, previousAttempt.id)
          : null;
      const originalHead = (await this.git.inspectWorktree({ worktreePath, baseSha })).headSha;
      const workerPrompt = composeWorkerPrompt(packet, adapter.kind === 'api' ? 'edits' : 'report');
      const reviewFeedback =
        previousVerdict?.verdict === 'reject'
          ? '\n\nAddress these review findings in this attempt:\n' +
            JSON.stringify(
              previousVerdict.findings.map(({ issue, evidence, correction }) => ({
                issue,
                evidence,
                correction,
              })),
            )
          : '';
      const attemptNo = priorAttempts.length + 1;
      const runId = randomUUID();
      const attempt = this.repo.createTaskAttempt({
        id: runId,
        taskId: task.id,
        attemptNo,
        adapter: adapter.id,
        idempotencyKey: `${mission.id}:${task.id}:attempt-${attemptNo}`,
      });
      activeAttemptId = attempt.id;

      const runningTask = this.repo.transitionTask(task.id, 'running', adapter.id, {
        attemptId: attempt.id,
        attemptNo,
        contextPacketHash: packet.packetHash,
        [CONTEXT_PACKET_CHARS_FIELD]: packet.charCount,
      });
      this.eventBus.publish(runningTask.event);

      const agentTask = AgentTaskSchema.parse({
        taskId: task.id,
        missionId: mission.id,
        planRevision: plan.revision,
        objective: task.objective,
        acceptanceCriteria:
          task.acceptanceCriteria.length > 0 ? task.acceptanceCriteria : ['Satisfy task objective'],
        worktreePath,
        baseSha,
        contextPacketHash: packet.packetHash,
        dependencies: task.dependencies,
        timeoutSeconds: this.config.limits.runTimeoutSeconds,
        fileHints: task.fileOwnershipHints,
      });

      this.repo.updateTaskAttempt(attempt.id, { status: 'starting' });
      const runEntry = { runId, adapter, cancelled: false };
      this.activeRunByTask.set(task.id, runEntry);

      let persistedAgentEvents = 0;
      const handle = await adapter.start(
        {
          runId,
          task: agentTask,
          prompt: workerPrompt + reviewFeedback,
          maxLogBytes: this.config.limits.maxLogBytesPerRun,
        },
        (agentEvt) => {
          const isEphemeral =
            agentEvt.type === 'output' ||
            agentEvt.type === 'progress' ||
            agentEvt.type === 'heartbeat';
          if (isEphemeral && persistedAgentEvents >= 2_000) return;
          if (isEphemeral) persistedAgentEvents += 1;
          const persisted = this.repo.appendEvent(
            mission.id,
            `agent.${agentEvt.type}`,
            adapter.id,
            {
              taskId: task.id,
              runId,
              sequence: agentEvt.sequence,
              ...agentEvt.payload,
            },
          );
          this.eventBus.publish(persisted);
        },
      );

      if (runEntry.cancelled || this.repo.getTask(task.id)?.status !== 'running') {
        runEntry.cancelled = true;
        await adapter.cancel(runId).catch(() => undefined);
      }

      this.repo.updateTaskAttempt(attempt.id, { status: 'running', pid: handle.pid });

      const outcome = await handle.done;
      this.activeRunByTask.delete(task.id);
      activeAttemptId = null;

      this.repo.updateTaskAttempt(attempt.id, {
        status: outcome.status,
        exitCode: outcome.exitCode,
        errorClass: outcome.errorClass,
        providerSessionId: outcome.providerSessionId,
        endedAt: new Date().toISOString(),
      });

      const latestTask = this.repo.getTask(task.id);
      if (!latestTask || latestTask.status !== 'running') {
        return;
      }

      if (outcome.status !== 'succeeded') {
        if (outcome.errorClass) {
          this.recordProviderHealth(
            adapter.id,
            outcome.errorClass,
            sanitizeStreamText(outcome.stderrSummary, 500),
          );
        }
        const targetState = outcome.status === 'cancelled' ? 'cancelled' : 'failed';
        const retryAfterMs =
          outcome.errorClass === 'quota_or_rate_limit'
            ? Math.min(60_000, 2_000 * 2 ** Math.max(0, attemptNo - 1))
            : null;
        const moved = this.repo.transitionTask(task.id, targetState, adapter.id, {
          attemptId: attempt.id,
          errorClass: outcome.errorClass,
          exitCode: outcome.exitCode,
          retryAfterMs,
          stderrSummary: sanitizeStreamText(outcome.stderrSummary, 1024),
        });
        this.eventBus.publish(moved.event);
        return;
      }

      const latestMission = this.repo.getMission(mission.id);
      const staleness = checkPacketStaleness(
        packet,
        latestMission?.approvedPlanRevision ?? plan.revision,
        this.repo.listDecisions(mission.id),
      );
      if (staleness.stale) {
        const blocked = this.repo.transitionTask(task.id, 'blocked', 'orchestrator', {
          reason: `Worker output quarantined due to stale context: ${staleness.reasons.join(' ')}`,
          staleContext: true,
        });
        this.eventBus.publish(blocked.event);
        return;
      }

      let inspection = await this.git.inspectWorktree({ worktreePath, baseSha });
      const parsedReport = tryExtractWorkerReport(outcome.finalText);

      // Sandboxed CLIs and API models cannot commit. Triad commits their changes so the
      // review and merge gates see a real diff. Protected paths block the commit.
      if (
        (!inspection.hasNewCommit || mission.providers) &&
        inspection.uncommittedFiles.length > 0
      ) {
        let commit: Awaited<ReturnType<GitPort['commitWorktreeChanges']>>;
        try {
          commit = await this.git.commitWorktreeChanges({
            worktreePath,
            message: `${task.title}\n\nTriad task ${task.id}, mission ${mission.id.slice(0, 8)}. Changes written by ${adapter.id}.`,
            isPathAllowed: (path) => !isProtectedPath(normalizeWorkerPath(path) ?? path),
          });
        } catch (err) {
          const failed = this.repo.transitionTask(task.id, 'failed', 'orchestrator', {
            errorClass: 'unsafe_action',
            reason: sanitizeStreamText(err instanceof Error ? err.message : String(err), 1000),
          });
          this.eventBus.publish(failed.event);
          return;
        }
        if (commit.rejectedFiles.length > 0) {
          const failed = this.repo.transitionTask(task.id, 'failed', 'orchestrator', {
            errorClass: 'unsafe_action',
            reason: `The worker changed protected paths, so nothing was committed: ${commit.rejectedFiles.slice(0, 10).join(', ')}`,
          });
          this.eventBus.publish(failed.event);
          return;
        }
        if (commit.committed) {
          const committedEvt = this.repo.appendEvent(
            mission.id,
            'task.committed_by_triad',
            'orchestrator',
            {
              taskId: task.id,
              headSha: commit.headSha,
              files: commit.files.slice(0, 200),
            },
          );
          this.eventBus.publish(committedEvt);
          inspection = await this.git.inspectWorktree({ worktreePath, baseSha });
        }
      }

      // A run only counts if it produced a real change on top of the pinned base.
      if (!inspection.hasNewCommit || inspection.headSha === originalHead) {
        const failed = this.repo.transitionTask(task.id, 'failed', 'orchestrator', {
          errorClass: 'invalid_output',
          reason: 'The worker finished without changing any files in its worktree.',
        });
        this.eventBus.publish(failed.event);
        return;
      }

      // Persist worker proposed context strictly as `proposed` (never auto-verified)
      if (parsedReport) {
        for (const prop of parsedReport.proposedContext) {
          const safeTitle = sanitizeStreamText(prop.title, 300);
          const safeBody = sanitizeStreamText(prop.body, 4000);
          this.repo.createContextRecord({
            id: randomUUID(),
            projectId: project.id,
            missionId: mission.id,
            taskId: task.id,
            kind: prop.kind,
            title: safeTitle,
            bodyOrPath: safeBody,
            sha256: sha256(safeBody),
            sourceEventId: null,
            sourceCommit: inspection.headSha,
            revision: 1,
            verificationStatus: 'proposed',
            confidence: 0.5,
          });
        }
      }

      if (this.repo.getTask(task.id)?.status !== 'running') return;
      if (mission.providers?.reviewerId) {
        this.persistContentAddressedArtifact(
          project.repoPath,
          task.id,
          'review_input',
          {
            attemptId: attempt.id,
            headSha: inspection.headSha,
            workerReport: parsedReport,
          } satisfies PendingTaskReview,
          inspection.headSha,
        );
      }
      const inReview = this.repo.transitionTask(task.id, 'review', adapter.id, {
        headSha: inspection.headSha,
        changedFiles: inspection.changedFiles,
        diffStat: inspection.diffStat,
      });
      this.eventBus.publish(inReview.event);

      await this.completeReview(mission, project, inReview.task, attempt, inspection, parsedReport);
    } catch (err) {
      this.activeRunByTask.delete(task.id);
      if (createdWorktreePath) {
        await this.git
          .removeWorktree({
            repoPath: project.repoPath,
            worktreePath: createdWorktreePath,
            allowDirty: true,
          })
          .catch(() => undefined);
      }
      if (activeAttemptId) {
        try {
          const attemptRow = this.repo
            .listTaskAttempts(task.id)
            .find((a) => a.id === activeAttemptId);
          if (attemptRow && ['queued', 'starting', 'running'].includes(attemptRow.status)) {
            this.repo.updateTaskAttempt(activeAttemptId, {
              status: 'failed',
              errorClass: 'internal_error',
              endedAt: new Date().toISOString(),
            });
          }
        } catch {
          // Best-effort attempt cleanup
        }
      }
      const current = this.repo.getTask(task.id);
      if (
        current &&
        (current.status === 'leased' || current.status === 'running' || current.status === 'review')
      ) {
        try {
          const failed = this.repo.transitionTask(
            task.id,
            current.status === 'review' ? 'blocked' : 'failed',
            'orchestrator',
            {
              errorClass: 'internal_error',
              message: sanitizeStreamText(err instanceof Error ? err.message : String(err), 1000),
            },
          );
          this.eventBus.publish(failed.event);
        } catch {
          // Task may have transitioned concurrently
        }
      }
    } finally {
      const m = this.repo.getMission(task.missionId);
      if (m && m.status === 'executing') {
        void this.dispatchReadyTasks(m.id).catch(() => undefined);
      }
    }
  }

  private requireMissionProfiles(providers: MissionProviders, requireReady = false): AdapterPort[] {
    if (this.usesMockExecution) {
      throw new OrchestratorError(
        'LIVE_MISSION_REQUIRED',
        'Switch to live execution for a dedicated-review mission.',
      );
    }
    const ready = new Set(this.usableLiveAdapters().map(({ id }) => id));
    const accountHomes = new Set<string>();
    return [...providers.workerIds, ...(providers.reviewerId ? [providers.reviewerId] : [])].map(
      (id) => {
        const profile = this.config.providers.find((entry) => entry.id === id && entry.enabled);
        const adapter = this.adapters.get(id);
        if (!profile || !adapter || adapter.kind === 'mock' || (requireReady && !ready.has(id))) {
          throw new OrchestratorError(
            'MISSION_PROVIDER_UNAVAILABLE',
            `Provider "${id}" is unavailable. Check it in Settings and test it in Setup.`,
            true,
          );
        }
        const kind = profile.type === 'cli' ? (profile.adapter ?? profile.id) : null;
        const isCodex = kind === 'codex';
        if (id === providers.reviewerId && !isCodex) {
          throw new OrchestratorError(
            'CODEX_REVIEWER_REQUIRED',
            'Choose a Codex profile for read-only code review.',
          );
        }
        if (
          profile.type === 'cli' &&
          (isCodex || kind === 'claude' || kind === 'antigravity' || kind === 'gemini')
        ) {
          const home = isCodex
            ? (profile.codexHome ?? resolve(homedir(), '.codex'))
            : kind === 'claude'
              ? (profile.claudeHome ?? resolve(homedir(), '.claude'))
              : (profile.antigravityHome ?? resolve(homedir(), '.gemini'));
          if (!isAbsolute(home)) {
            throw new OrchestratorError(
              'ACCOUNT_DIRECTORY_REQUIRED',
              `Set an absolute account directory for "${id}" in Settings.`,
            );
          }
          let canonical = resolve(home);
          try {
            canonical = realpathSync.native(canonical);
          } catch {
            // A profile directory may not exist before its first login.
          }
          if (process.platform === 'win32') canonical = canonical.toLowerCase();
          const account = kind + ':' + canonical;
          if (accountHomes.has(account)) {
            throw new OrchestratorError(
              'DUPLICATE_ACCOUNT_DIRECTORY',
              'Select separate account directories for each profile.',
            );
          }
          accountHomes.add(account);
        }
        return adapter;
      },
    );
  }

  private selectMissionWorker(providers: MissionProviders, workerId: string): AdapterPort {
    const worker = this.usableLiveAdapters().find(({ id }) => id === workerId);
    if (!providers.workerIds.includes(workerId) || !worker || this.usesMockExecution) {
      throw new OrchestratorError(
        'MISSION_WORKER_UNAVAILABLE',
        `Assigned worker "${workerId}" is unavailable. Restore the profile in Settings and retry.`,
        true,
      );
    }
    return worker;
  }

  private readVerifiedArtifact(project: Project, taskId: string, type: string): unknown {
    const artifact = this.repo.listArtifacts(taskId).find((item) => item.type === type);
    if (!artifact || !/^[0-9a-f]{64}$/.test(artifact.sha256)) return null;
    try {
      const contents = readFileSync(
        projectDataPath(project.repoPath, 'artifacts', `${artifact.sha256}.json`),
        'utf8',
      );
      return sha256(contents) === artifact.sha256 ? JSON.parse(contents) : null;
    } catch {
      return null;
    }
  }

  private readReviewArtifact(project: Project, taskId: string, type: string): unknown {
    return this.readVerifiedArtifact(project, taskId, type);
  }

  private readLiveReviewVerdict(
    project: Project,
    taskId: string,
    attemptId: string,
  ): ReviewVerdict | null {
    const record = this.readReviewArtifact(project, taskId, 'live_review_verdict') as {
      attemptId?: unknown;
      verdict?: unknown;
    } | null;
    if (record?.attemptId !== attemptId) return null;
    const parsed = ReviewVerdictSchema.safeParse(record.verdict);
    return parsed.success ? parsed.data : null;
  }

  private hasRequiredReview(
    providers: MissionProviders,
    task: TaskRecord,
    approval: ApprovalRecord | undefined,
  ): boolean {
    const attempt = this.repo.listTaskAttempts(task.id).at(-1);
    const verdict = ReviewVerdictSchema.safeParse(approval?.evidence.liveReview);
    return Boolean(
      attempt &&
      attempt.status === 'succeeded' &&
      providers.workerIds.includes(attempt.adapter) &&
      approval?.evidence.attemptId === attempt.id &&
      verdict.success &&
      verdict.data.taskId === task.id &&
      verdict.data.reviewer === providers.reviewerId &&
      verdict.data.verdict === 'approve' &&
      verdict.data.commitSha === approval.evidence.headSha,
    );
  }

  private async retryPendingReview(
    mission: Mission,
    task: TaskRecord,
    attempt: TaskAttemptRecord,
  ): Promise<TaskRecord | null> {
    const project = this.repo.getProject(mission.projectId);
    if (!project || !task.worktreePath || !task.baseSha) return null;
    const snapshot = this.loadContextSnapshot(project, task.id);
    if (
      !snapshot ||
      checkPacketStaleness(
        snapshot,
        mission.approvedPlanRevision,
        this.repo.listDecisions(mission.id),
      ).stale
    )
      return null;
    const input = this.readReviewArtifact(
      project,
      task.id,
      'review_input',
    ) as Partial<PendingTaskReview> | null;
    if (
      !input ||
      input.attemptId !== attempt.id ||
      this.readLiveReviewVerdict(project, task.id, attempt.id)?.verdict === 'reject'
    )
      return null;
    const inspection = await this.git.inspectWorktree({
      worktreePath: task.worktreePath,
      baseSha: task.baseSha,
    });
    if (
      inspection.headSha !== input.headSha ||
      inspection.uncommittedFiles.length > 0 ||
      !inspection.hasNewCommit
    )
      return null;
    if (this.repo.getTask(task.id)?.status !== 'blocked') return null;
    if (this.repo.getMission(mission.id)?.status !== 'executing') {
      throw new OrchestratorError(
        'MISSION_NOT_EXECUTING',
        'Resume the mission before retrying the review.',
      );
    }
    const active = this.repo
      .listTasks(mission.id)
      .filter(({ status }) => ['leased', 'running', 'review'].includes(status));
    if (
      active.length >=
      Math.min(this.config.limits.maxConcurrentRuns, mission.providers?.maxParallel ?? Infinity)
    ) {
      throw new OrchestratorError(
        'RUN_LIMIT_REACHED',
        'Wait for an active run to finish before retrying review.',
        true,
      );
    }
    const moved = this.repo.transitionTask(task.id, 'review', 'user', {
      attemptId: attempt.id,
      headSha: inspection.headSha,
    });
    this.eventBus.publish(moved.event);
    try {
      await this.completeReview(
        mission,
        project,
        moved.task,
        attempt,
        inspection,
        WorkerReportSchema.safeParse(input.workerReport).data ?? null,
      );
    } catch (err) {
      if (this.repo.getTask(task.id)?.status === 'review') {
        const blocked = this.repo.transitionTask(task.id, 'blocked', 'orchestrator', {
          errorClass: 'internal_error',
          message: sanitizeStreamText(err instanceof Error ? err.message : String(err), 1000),
        });
        this.eventBus.publish(blocked.event);
      }
    } finally {
      if (this.repo.getMission(mission.id)?.status === 'executing')
        void this.dispatchReadyTasks(mission.id).catch(() => undefined);
    }
    return this.repo.getTask(task.id) ?? moved.task;
  }

  private async completeReview(
    mission: Mission,
    project: Project,
    task: TaskRecord,
    attempt: TaskAttemptRecord,
    inspection: WorktreeInspection,
    workerReport: WorkerReport | null,
  ): Promise<void> {
    if (!task.baseSha || !task.worktreePath) throw new Error('Missing worktree for code review.');
    const { baseSha, worktreePath } = task;
    const { headSha } = inspection;
    let verdict = evaluateTaskDiffReview({
      ...inspection,
      task,
      workerProvider: attempt.adapter,
      reviewerProvider: this.usesMockExecution ? 'mock' : 'orchestrator',
      baseSha,
      workerReport,
    });
    let liveReview: ReviewVerdict | undefined;

    if (verdict.verdict === 'approve' && mission.providers?.reviewerId) {
      const reviewerId = mission.providers.reviewerId;
      const reviewer = this.usableLiveAdapters().find(({ id }) => id === reviewerId);
      const profile = this.config.providers.find(({ id }) => id === reviewerId);
      if (
        this.usesMockExecution ||
        !reviewer ||
        reviewerId === attempt.adapter ||
        profile?.type !== 'cli' ||
        (profile.adapter ?? profile.id) !== 'codex' ||
        !profile.enabled
      ) {
        const blocked = this.repo.transitionTask(task.id, 'blocked', reviewerId, {
          attemptId: attempt.id,
          headSha,
          message:
            'The dedicated reviewer is unavailable. Test its profile in Setup and retry review.',
        });
        this.eventBus.publish(blocked.event);
        return;
      }
      const agentTask = AgentTaskSchema.parse({
        taskId: task.id,
        missionId: mission.id,
        planRevision: mission.approvedPlanRevision,
        objective: task.objective,
        acceptanceCriteria: task.acceptanceCriteria.length
          ? task.acceptanceCriteria
          : [task.objective],
        worktreePath,
        baseSha,
        timeoutSeconds: this.config.limits.runTimeoutSeconds,
        contextPacketHash: sha256(`review:${attempt.id}:${headSha}`),
      });
      const runId = randomUUID();
      const reviewEntry = { runId, adapter: reviewer, cancelled: false };
      this.activeRunByTask.set(task.id, reviewEntry);
      const started = this.repo.appendEvent(mission.id, 'task.review_started', reviewerId, {
        taskId: task.id,
        attemptId: attempt.id,
        runId,
        headSha,
      });
      this.eventBus.publish(started);
      const result = await runLiveTaskReview({
        reviewer,
        runId,
        task: agentTask,
        headSha,
        diffPreview: inspection.diffPreview,
        changedFiles: inspection.changedFiles,
        workerReport,
        maxLogBytes: this.config.limits.maxLogBytesPerRun,
      }).finally(() => this.activeRunByTask.delete(task.id));
      if (this.repo.getTask(task.id)?.status !== 'review') return;
      if (!result.ok) {
        this.recordProviderHealth(reviewerId, result.errorClass, result.message);
        const blocked = this.repo.transitionTask(task.id, 'blocked', reviewerId, {
          attemptId: attempt.id,
          headSha,
          errorClass: result.errorClass,
          message: result.message,
        });
        this.eventBus.publish(blocked.event);
        return;
      }
      const current = await this.git.inspectWorktree({ worktreePath, baseSha });
      if (this.repo.getTask(task.id)?.status !== 'review') return;
      if (current.headSha !== headSha || current.uncommittedFiles.length > 0) {
        const blocked = this.repo.transitionTask(task.id, 'blocked', reviewerId, {
          attemptId: attempt.id,
          headSha,
          message: 'The worktree changed during review. Retry the task.',
        });
        this.eventBus.publish(blocked.event);
        return;
      }
      liveReview = result.verdict;
      verdict = liveReview;
      this.persistContentAddressedArtifact(
        project.repoPath,
        task.id,
        'live_review_verdict',
        {
          attemptId: attempt.id,
          verdict: liveReview,
        },
        headSha,
      );
    }

    this.persistContentAddressedArtifact(
      project.repoPath,
      task.id,
      'review_verdict',
      verdict,
      headSha,
    );
    if (verdict.verdict === 'reject') {
      const blocked = this.repo.transitionTask(task.id, 'blocked', verdict.reviewer, {
        attemptId: attempt.id,
        headSha,
        errorClass: 'test_failed',
        reviewVerdict: 'reject',
        summary: verdict.summary,
        findings: verdict.findings,
      });
      this.eventBus.publish(blocked.event);
      return;
    }

    if (liveReview) {
      for (const prior of this.repo.listApprovals(mission.id)) {
        if (
          prior.taskId === task.id &&
          prior.action === 'merge_to_target' &&
          prior.status === 'pending'
        ) {
          this.repo.resolveApproval(prior.id, 'rejected', 'orchestrator');
        }
      }
    }
    this.repo.createApproval({
      id: randomUUID(),
      missionId: mission.id,
      taskId: task.id,
      action: 'merge_to_target',
      status: 'pending',
      actor: null,
      evidence: {
        branch: task.branch,
        baseSha,
        headSha,
        changedFiles: inspection.changedFiles,
        reviewSummary: verdict.summary,
        ...(liveReview ? { attemptId: attempt.id, liveReview } : {}),
      },
    });
    const moved = this.repo.transitionTask(task.id, 'integration', verdict.reviewer, {
      attemptId: attempt.id,
      headSha,
      changedFiles: inspection.changedFiles,
      reviewSummary: verdict.summary,
      reviewer: verdict.reviewer,
    });
    this.eventBus.publish(moved.event);
  }

  /**
   * Picks the adapter for a task. A task's preferred provider is used when it is available;
   * otherwise the least busy available provider runs it. Works with any number of providers.
   */
  private selectAdapter(preference: TaskRecord['providerPreference']): AdapterPort {
    if (this.usesMockExecution) {
      const mock = this.adapters.get('mock');
      if (mock) return mock;
      throw new OrchestratorError('NO_MOCK_ADAPTER', 'The offline mock adapter is unavailable.');
    }

    const usable = this.usableLiveAdapters();
    const preferred = usable.find((a) => a.id === preference);
    if (preferred) return preferred;

    const load = new Map<string, number>();
    for (const run of this.activeRunByTask.values()) {
      load.set(run.adapter.id, (load.get(run.adapter.id) ?? 0) + 1);
    }
    let best: AdapterPort | null = null;
    for (const adapter of usable) {
      if (!best || (load.get(adapter.id) ?? 0) < (load.get(best.id) ?? 0)) best = adapter;
    }
    if (best) return best;

    const caps = this.repo.listCapabilities().filter((c) => c.provider !== 'mock');
    const summary = caps.length
      ? caps.map((c) => `${c.label ?? c.provider}: ${c.status.replace(/_/g, ' ')}`).join('; ')
      : 'no providers probed yet';
    throw new OrchestratorError(
      'NO_AVAILABLE_ADAPTER',
      `No provider is ready to run tasks (${summary}). Add or fix a provider in Settings, probe it in Setup, or switch to mock mode.`,
    );
  }
  private loadContextSnapshot(
    project: Project,
    taskId: string,
  ): Pick<ContextPacket, 'planRevision' | 'decisionWatermark'> | null {
    return this.readVerifiedArtifact(project, taskId, 'context_packet') as Pick<
      ContextPacket,
      'planRevision' | 'decisionWatermark'
    > | null;
  }

  private async cancelActiveRunsForMission(missionId: string): Promise<void> {
    const tasks = this.repo.listTasks(missionId);
    await Promise.all(
      tasks.map(async (t) => {
        const active = this.activeRunByTask.get(t.id);
        if (active) {
          active.cancelled = true;
          await active.adapter.cancel(active.runId);
        }
      }),
    );
  }

  private requireTaskWithProject(taskId: string): {
    project: Project;
    mission: Mission;
    task: TaskRecord;
  } {
    const task = this.repo.getTask(taskId);
    if (!task) throw new OrchestratorError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
    const mission = this.repo.getMission(task.missionId);
    if (!mission) {
      throw new OrchestratorError('MISSION_NOT_FOUND', `Mission not found: ${task.missionId}`);
    }
    const project = this.repo.getProject(mission.projectId);
    if (!project) {
      throw new OrchestratorError('PROJECT_NOT_FOUND', `Project not found: ${mission.projectId}`);
    }
    return { project, mission, task };
  }
}
