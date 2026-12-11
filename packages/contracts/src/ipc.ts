import { z } from 'zod';
import {
  ApprovalRecordSchema,
  CapabilityReportSchema,
  ContextRecordKindSchema,
  DecisionRecordSchema,
  EventRecordSchema,
  ExportLocationSchema,
  GitShaSchema,
  IsoDateTimeSchema,
  MergePreviewSchema,
  MergeResultSchema,
  MissionDetailSchema,
  MissionMetricsSchema,
  MissionSchema,
  MissionProvidersSchema,
  PlanRecordSchema,
  ProjectSchema,
  ProviderIdSchema,
  ProviderTestResultSchema,
  SubscriptionVendorSchema,
  StoredContextRecordSchema,
  TaskRecordSchema,
  TriadConfigSchema,
} from './schemas.js';

export const ApiErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const AccountFlowSchema = z.object({
  phase: z.enum(['waiting', 'testing', 'connected', 'failed']),
  vendor: SubscriptionVendorSchema,
  providerId: ProviderIdSchema,
  canOpenBrowser: z.boolean(),
  needsCode: z.boolean(),
  message: z.string(),
});
export type AccountFlow = z.infer<typeof AccountFlowSchema>;

const CliAccountSchema = z.object({
  id: ProviderIdSchema,
  vendor: SubscriptionVendorSchema,
  name: z.string(),
  status: z.enum(['signed_in', 'signed_out', 'unknown']),
  enabled: z.boolean(),
  shared: z.boolean(),
});
export type CliAccount = z.infer<typeof CliAccountSchema>;

export const IpcSchemas = {
  'accounts.start': {
    req: z
      .object({ vendor: SubscriptionVendorSchema, providerId: ProviderIdSchema.optional() })
      .strict(),
    res: AccountFlowSchema,
  },
  'accounts.status': { req: z.object({}).strict(), res: AccountFlowSchema.nullable() },
  'accounts.list': { req: z.object({}).strict(), res: z.array(CliAccountSchema) },
  'accounts.setEnabled': {
    req: z.object({ providerId: ProviderIdSchema, enabled: z.boolean() }).strict(),
    res: z.boolean(),
  },
  'accounts.remove': {
    req: z.object({ providerId: ProviderIdSchema }).strict(),
    res: z.boolean(),
  },
  'accounts.openBrowser': { req: z.object({}).strict(), res: z.boolean() },
  'accounts.code': {
    req: z
      .object({
        code: z
          .string()
          .trim()
          .min(1)
          .max(1024)
          .regex(/^[^\r\n]+$/),
      })
      .strict(),
    res: z.boolean(),
  },
  'accounts.cancel': { req: z.object({}).strict(), res: z.boolean() },
  'accounts.install': {
    req: z.object({ vendor: SubscriptionVendorSchema }).strict(),
    res: z.boolean(),
  },
  'accounts.installHelp': {
    req: z.object({ vendor: SubscriptionVendorSchema }).strict(),
    res: z.boolean(),
  },

  'project.open': {
    req: z.object({ path: z.string().min(1) }).strict(),
    res: ProjectSchema,
  },
  'project.initialize': {
    req: z.object({ path: z.string().min(1) }).strict(),
    res: ProjectSchema,
  },
  'providers.status': { req: z.object({}).strict(), res: z.array(CapabilityReportSchema) },
  'project.list': {
    req: z.object({}).strict(),
    res: z.array(ProjectSchema),
  },
  'project.deleteData': {
    req: z.object({ projectId: z.string().min(1) }).strict(),
    res: z.object({ deleted: z.boolean() }),
  },
  'providers.probe': {
    req: z.object({}).strict(),
    res: z.array(CapabilityReportSchema),
  },
  /** Sends one short read-only prompt to a provider and reports whether it answered. */
  'providers.test': {
    req: z.object({ providerId: ProviderIdSchema }).strict(),
    res: ProviderTestResultSchema,
  },
  /** Lists provider ids that have an API key stored in the OS-encrypted key store. */
  'secrets.status': {
    req: z.object({}).strict(),
    res: z.object({ available: z.boolean(), storedProviderIds: z.array(ProviderIdSchema) }),
  },
  /** Stores an API key. Keys never travel back to the renderer. */
  'secrets.set': {
    req: z
      .object({ providerId: ProviderIdSchema, apiKey: z.string().trim().min(8).max(4096) })
      .strict(),
    res: z.object({ stored: z.boolean() }),
  },
  'secrets.clear': {
    req: z.object({ providerId: ProviderIdSchema }).strict(),
    res: z.object({ cleared: z.boolean() }),
  },
  'mission.create': {
    req: z
      .object({
        projectId: z.string().min(1),
        prompt: z.string().min(1).max(20000),
        providers: MissionProvidersSchema.optional(),
      })
      .strict(),
    res: MissionSchema,
  },
  'mission.list': {
    req: z.object({ projectId: z.string().min(1) }).strict(),
    res: z.array(MissionSchema),
  },
  'mission.plan': {
    req: z.object({ missionId: z.string().min(1) }).strict(),
    res: PlanRecordSchema,
  },
  'mission.approvePlan': {
    req: z
      .object({
        missionId: z.string().min(1),
        revision: z.number().int().min(1),
        assignments: z.record(z.string().min(1), ProviderIdSchema).optional(),
      })
      .strict(),
    res: ApprovalRecordSchema,
  },
  'mission.start': {
    req: z.object({ missionId: z.string().min(1), idempotencyKey: z.string().min(1) }).strict(),
    res: MissionSchema,
  },
  'mission.pause': {
    req: z.object({ missionId: z.string().min(1) }).strict(),
    res: MissionSchema,
  },
  'mission.cancel': {
    req: z.object({ missionId: z.string().min(1) }).strict(),
    res: MissionSchema,
  },
  'mission.get': {
    req: z.object({ missionId: z.string().min(1) }).strict(),
    res: MissionDetailSchema,
  },
  'mission.metrics': {
    req: z.object({ missionId: z.string().min(1) }).strict(),
    res: MissionMetricsSchema,
  },
  'task.retry': {
    req: z.object({ taskId: z.string().min(1) }).strict(),
    res: TaskRecordSchema,
  },
  'task.cancel': {
    req: z.object({ taskId: z.string().min(1) }).strict(),
    res: TaskRecordSchema,
  },
  'approval.resolve': {
    req: z
      .object({
        approvalId: z.string().min(1),
        decision: z.enum(['approved', 'rejected']),
        actor: z.string().min(1).optional(),
      })
      .strict(),
    res: ApprovalRecordSchema,
  },
  'decision.record': {
    req: z
      .object({
        missionId: z.string().min(1),
        key: z.string().min(1),
        question: z.string().min(1),
        choice: z.string().min(1),
        rationale: z.string().min(1),
        approver: z.string().min(1).default('user'),
      })
      .strict(),
    res: DecisionRecordSchema,
  },
  'context.list': {
    req: z
      .object({
        missionId: z.string().min(1),
        kind: ContextRecordKindSchema.optional(),
      })
      .strict(),
    res: z.array(StoredContextRecordSchema),
  },
  'integration.preview': {
    req: z.object({ taskId: z.string().min(1) }).strict(),
    res: MergePreviewSchema,
  },
  'integration.approve': {
    req: z
      .object({
        taskId: z.string().min(1),
        expectedBaseSha: GitShaSchema,
        expectedTaskSha: GitShaSchema.optional(),
      })
      .strict(),
    res: MergeResultSchema,
  },
  'mission.export': {
    req: z.object({ missionId: z.string().min(1), format: z.enum(['json', 'md']) }).strict(),
    res: ExportLocationSchema,
  },
  'events.subscribe': {
    req: z
      .object({ missionId: z.string().min(1), sinceSequence: z.number().int().min(0) })
      .strict(),
    res: z.object({
      subscriptionId: z.string().min(1),
      replayed: z.array(EventRecordSchema),
    }),
  },
  'events.unsubscribe': {
    req: z.object({ subscriptionId: z.string().min(1) }).strict(),
    res: z.object({ unsubscribed: z.boolean() }),
  },
  'config.get': {
    req: z.object({}).strict(),
    res: TriadConfigSchema,
  },
  'config.update': {
    req: TriadConfigSchema,
    res: TriadConfigSchema,
  },
  'system.backup': {
    req: z.object({}).strict(),
    res: z.object({
      path: z.string().min(1),
      createdAt: IsoDateTimeSchema,
    }),
  },
  'system.pruneLogs': {
    req: z.object({ retentionDays: z.number().int().min(1).max(365).optional() }).strict(),
    res: z.object({ prunedCount: z.number().int().min(0) }),
  },
} as const;

export type IpcChannel = keyof typeof IpcSchemas;
export type IpcRequest<C extends IpcChannel> = z.infer<(typeof IpcSchemas)[C]['req']>;
export type IpcResponse<C extends IpcChannel> = z.infer<(typeof IpcSchemas)[C]['res']>;
