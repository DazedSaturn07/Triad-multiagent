import { randomUUID } from 'node:crypto';
import {
  IpcSchemas,
  sanitizeStreamText,
  sanitizeUnknownPayload,
  type ApiError,
  type EventRecord,
  type IpcChannel,
  type IpcRequest,
  type IpcResponse,
} from '@triad/contracts';
import { OrchestratorError, StateTransitionError, type TriadOrchestrator } from '@triad/core';
import { GitOperationError } from '@triad/git';
import { ZodError } from 'zod';
import type { AccountSignIn } from './account-sign-in.js';
import type { SecretStore } from './safe-secret-store.js';

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

export interface SubscriptionSink {
  send(event: EventRecord): void;
}

export interface IpcRouterOptions {
  /** Encrypted API key storage. Without it, the secrets channels report unavailable. */
  readonly secrets?: SecretStore;
  readonly accounts?: AccountSignIn;
  /** Called after a key is stored or removed, so the host can refresh provider status. */
  readonly onSecretsChanged?: (providerId: string) => void;
}

const MAX_SUBSCRIPTIONS = 32;

export class TypedIpcRouter {
  private readonly orchestrator: TriadOrchestrator;
  private readonly options: IpcRouterOptions;
  private readonly subscriptions = new Map<string, () => void>();

  constructor(orchestrator: TriadOrchestrator, options: IpcRouterOptions = {}) {
    this.orchestrator = orchestrator;
    this.options = options;
  }

  private requireApiProvider(providerId: string): void {
    const provider = this.orchestrator.getConfig().providers.find((p) => p.id === providerId);
    if (!provider || provider.type !== 'api') {
      throw new OrchestratorError(
        'PROVIDER_NOT_FOUND',
        `"${providerId}" is not a configured API provider. Save it in Settings first.`,
      );
    }
  }

  private requireSecrets(): SecretStore {
    if (!this.options.secrets) {
      throw new OrchestratorError('SECRETS_UNAVAILABLE', 'API key storage is not available.');
    }
    return this.options.secrets;
  }

  private requireAccounts(): AccountSignIn {
    if (!this.options.accounts)
      throw new OrchestratorError(
        'ACCOUNTS_UNAVAILABLE',
        'Sign-in is unavailable in this session.',
      );
    return this.options.accounts;
  }

  async handle<C extends IpcChannel>(
    channel: C,
    rawPayload: unknown,
    sink?: SubscriptionSink,
  ): Promise<IpcResult<IpcResponse<C>>> {
    const schema = IpcSchemas[channel];
    if (!schema) {
      return {
        ok: false,
        error: {
          code: 'UNKNOWN_CHANNEL',
          message: `Unsupported IPC channel: ${String(channel)}`,
          retryable: false,
        },
      };
    }

    try {
      const parsedReq = schema.req.parse(rawPayload ?? {}) as IpcRequest<C>;
      const rawRes = await this.dispatch(channel, parsedReq, sink);
      const parsedRes = schema.res.parse(rawRes) as IpcResponse<C>;
      return { ok: true, data: parsedRes };
    } catch (err) {
      return { ok: false, error: this.toApiError(err) };
    }
  }

  cleanupAllSubscriptions(): void {
    for (const unsub of this.subscriptions.values()) {
      unsub();
    }
    this.subscriptions.clear();
  }

  get activeSubscriptionCount(): number {
    return this.subscriptions.size;
  }

  private async dispatch<C extends IpcChannel>(
    channel: C,
    req: IpcRequest<C>,
    sink?: SubscriptionSink,
  ): Promise<unknown> {
    switch (channel) {
      case 'project.open': {
        const r = req as IpcRequest<'project.open'>;
        return this.orchestrator.openProject(r.path);
      }
      case 'project.initialize':
        return this.orchestrator.initializeProject((req as IpcRequest<'project.initialize'>).path);
      case 'providers.status':
        return this.orchestrator.listCachedCapabilities();
      case 'project.list':
        return this.orchestrator.listProjects();
      case 'project.deleteData': {
        const r = req as IpcRequest<'project.deleteData'>;
        return { deleted: this.orchestrator.deleteProjectData(r.projectId) };
      }
      case 'accounts.start': {
        const input = req as IpcRequest<'accounts.start'>;
        return this.requireAccounts().start(input.vendor, input.providerId);
      }
      case 'accounts.status':
        return this.requireAccounts().status();
      case 'accounts.list':
        return this.requireAccounts().list();
      case 'accounts.setEnabled': {
        const { providerId, enabled } = req as IpcRequest<'accounts.setEnabled'>;
        return this.requireAccounts().setEnabled(providerId, enabled);
      }
      case 'accounts.remove':
        return this.requireAccounts().remove((req as IpcRequest<'accounts.remove'>).providerId);
      case 'accounts.openBrowser':
        return this.requireAccounts().openBrowser();
      case 'accounts.code':
        return this.requireAccounts().submitCode((req as IpcRequest<'accounts.code'>).code);
      case 'accounts.cancel':
        return this.requireAccounts().cancel();
      case 'accounts.install':
        return this.requireAccounts().install((req as IpcRequest<'accounts.install'>).vendor);
      case 'accounts.installHelp':
        return this.requireAccounts().installHelp(
          (req as IpcRequest<'accounts.installHelp'>).vendor,
        );
      case 'providers.probe':
        return this.orchestrator.probeProviders();
      case 'providers.test': {
        const r = req as IpcRequest<'providers.test'>;
        return this.orchestrator.testProvider(r.providerId);
      }
      case 'secrets.status': {
        const secrets = this.options.secrets;
        if (!secrets) return { available: false, storedProviderIds: [] };
        return { available: await secrets.isAvailable(), storedProviderIds: await secrets.list() };
      }
      case 'secrets.set': {
        const r = req as IpcRequest<'secrets.set'>;
        this.requireApiProvider(r.providerId);
        const secrets = this.requireSecrets();
        if (!(await secrets.isAvailable())) {
          throw new OrchestratorError(
            'SECRETS_UNAVAILABLE',
            'OS encryption is not available on this machine. Set the key in an environment variable instead.',
          );
        }
        await secrets.set(r.providerId, r.apiKey);
        this.options.onSecretsChanged?.(r.providerId);
        return { stored: true };
      }
      case 'secrets.clear': {
        const r = req as IpcRequest<'secrets.clear'>;
        const cleared = await this.requireSecrets().delete(r.providerId);
        this.options.onSecretsChanged?.(r.providerId);
        return { cleared };
      }
      case 'mission.create': {
        const r = req as IpcRequest<'mission.create'>;
        return this.orchestrator.createMission(r.projectId, r.prompt, r.providers);
      }
      case 'mission.list': {
        const r = req as IpcRequest<'mission.list'>;
        return this.orchestrator.listMissions(r.projectId);
      }
      case 'mission.plan': {
        const r = req as IpcRequest<'mission.plan'>;
        return this.orchestrator.planMission(r.missionId);
      }
      case 'mission.approvePlan': {
        const r = req as IpcRequest<'mission.approvePlan'>;
        return this.orchestrator.approvePlan(r.missionId, r.revision, undefined, r.assignments);
      }
      case 'mission.start': {
        const r = req as IpcRequest<'mission.start'>;
        return this.orchestrator.startMission(r.missionId, r.idempotencyKey);
      }
      case 'mission.pause': {
        const r = req as IpcRequest<'mission.pause'>;
        return this.orchestrator.pauseMission(r.missionId);
      }
      case 'mission.cancel': {
        const r = req as IpcRequest<'mission.cancel'>;
        return this.orchestrator.cancelMission(r.missionId);
      }
      case 'mission.get': {
        const r = req as IpcRequest<'mission.get'>;
        return this.orchestrator.getMission(r.missionId);
      }
      case 'mission.metrics': {
        const r = req as IpcRequest<'mission.metrics'>;
        return this.orchestrator.getMissionMetrics(r.missionId);
      }
      case 'task.retry': {
        const r = req as IpcRequest<'task.retry'>;
        return this.orchestrator.retryTask(r.taskId);
      }
      case 'task.cancel': {
        const r = req as IpcRequest<'task.cancel'>;
        return this.orchestrator.cancelTask(r.taskId);
      }
      case 'approval.resolve': {
        const r = req as IpcRequest<'approval.resolve'>;
        return this.orchestrator.resolveApproval(r.approvalId, r.decision, undefined);
      }
      case 'decision.record': {
        const r = req as IpcRequest<'decision.record'>;
        return this.orchestrator.recordDecision({ ...r, approver: 'user' });
      }
      case 'context.list': {
        const r = req as IpcRequest<'context.list'>;
        return this.orchestrator.listContext(r.missionId, r.kind);
      }
      case 'integration.preview': {
        const r = req as IpcRequest<'integration.preview'>;
        return this.orchestrator.previewIntegration(r.taskId);
      }
      case 'integration.approve': {
        const r = req as IpcRequest<'integration.approve'>;
        return this.orchestrator.approveIntegration(
          r.taskId,
          r.expectedBaseSha,
          undefined,
          r.expectedTaskSha,
        );
      }
      case 'mission.export': {
        const r = req as IpcRequest<'mission.export'>;
        return this.orchestrator.exportMission(r.missionId, r.format);
      }
      case 'events.subscribe': {
        const r = req as IpcRequest<'events.subscribe'>;
        if (this.subscriptions.size >= MAX_SUBSCRIPTIONS) {
          throw new OrchestratorError(
            'SUBSCRIPTION_LIMIT_REACHED',
            'Too many active event subscriptions.',
            true,
          );
        }
        const subscriptionId = randomUUID();
        const replayed = this.orchestrator.repo.listEvents(r.missionId, r.sinceSequence, 500);
        const unsub = this.orchestrator.eventBus.subscribe(r.missionId, (evt) => {
          sink?.send(evt);
        });
        this.subscriptions.set(subscriptionId, unsub);
        return { subscriptionId, replayed };
      }
      case 'events.unsubscribe': {
        const r = req as IpcRequest<'events.unsubscribe'>;
        const unsub = this.subscriptions.get(r.subscriptionId);
        if (unsub) {
          unsub();
          this.subscriptions.delete(r.subscriptionId);
          return { unsubscribed: true };
        }
        return { unsubscribed: false };
      }
      case 'config.get':
        return this.orchestrator.getConfig();
      case 'config.update': {
        const r = req as IpcRequest<'config.update'>;
        return this.orchestrator.updateConfig(r);
      }
      case 'system.backup':
        return this.orchestrator.backupDatabase();
      case 'system.pruneLogs': {
        const r = req as IpcRequest<'system.pruneLogs'>;
        return this.orchestrator.pruneOldLogs(r.retentionDays);
      }
    }
  }

  private toApiError(err: unknown): ApiError {
    if (err instanceof ZodError) {
      return {
        code: 'VALIDATION_ERROR',
        message: 'Invalid IPC payload.',
        retryable: false,
        details: {
          issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      };
    }
    if (err instanceof OrchestratorError) {
      return {
        code: err.code,
        message: sanitizeStreamText(err.message, 2000),
        retryable: err.retryable,
        details: err.details
          ? (sanitizeUnknownPayload(err.details) as Record<string, unknown>)
          : undefined,
      };
    }
    if (err instanceof StateTransitionError) {
      return {
        code: err.code,
        message: sanitizeStreamText(err.message, 2000),
        retryable: false,
      };
    }
    if (err instanceof GitOperationError) {
      return {
        code: err.code,
        message: sanitizeStreamText(err.message, 2000),
        retryable: err.code === 'GIT_TIMEOUT',
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      code: 'INTERNAL_ERROR',
      message: sanitizeStreamText(msg, 2000),
      retryable: false,
    };
  }
}
