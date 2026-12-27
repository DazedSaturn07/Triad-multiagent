import { z } from 'zod';

// ── Primitives & Enums ──────────────────────────────────────────────────────

export const Sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'Must be 64-char lowercase hex SHA256');
export const GitShaSchema = z
  .string()
  .regex(/^[a-f0-9]{40,64}$/, 'Must be 40-64 char lowercase hex Git SHA');
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** Command-line agents with built-in adapters. Their ids double as provider ids. */
export const CLI_PROVIDER_IDS = ['codex', 'claude', 'gemini'] as const;
export type CliProviderId = (typeof CLI_PROVIDER_IDS)[number];
export const CLI_ADAPTER_KINDS = [...CLI_PROVIDER_IDS, 'antigravity'] as const;
export type CliAdapterKind = (typeof CLI_ADAPTER_KINDS)[number];
export const SUBSCRIPTION_VENDORS = ['codex', 'claude', 'antigravity'] as const;
export const SubscriptionVendorSchema = z.enum(SUBSCRIPTION_VENDORS);
export type SubscriptionVendor = z.infer<typeof SubscriptionVendorSchema>;
export const MAX_PROVIDER_ACCOUNTS = 7;
export const MAX_MISSION_WORKERS = MAX_PROVIDER_ACCOUNTS * SUBSCRIPTION_VENDORS.length;

export const MOCK_PROVIDER_ID = 'mock';
/** Ids that API providers may not use. `auto` means "let the scheduler choose". */
export const RESERVED_PROVIDER_IDS: readonly string[] = [
  ...CLI_PROVIDER_IDS,
  'antigravity',
  MOCK_PROVIDER_ID,
  'auto',
];

export const ProviderIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,39}$/,
    'Use 1-40 lowercase letters, digits, "-" or "_", starting with a letter or digit.',
  );
export type ProviderId = z.infer<typeof ProviderIdSchema>;

/** A configured provider id, or `auto` to let the scheduler pick an available provider. */
export const ProviderPreferenceSchema = ProviderIdSchema;
export type ProviderPreference = ProviderId;

export const MissionStatusSchema = z.enum([
  'draft',
  'planning',
  'awaiting_approval',
  'executing',
  'reviewing',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);
export type MissionStatus = z.infer<typeof MissionStatusSchema>;

export const TaskStatusSchema = z.enum([
  'backlog',
  'ready',
  'leased',
  'running',
  'review',
  'integration',
  'done',
  'blocked',
  'failed',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const RunStatusSchema = z.enum([
  'queued',
  'starting',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'unknown',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const FailureClassSchema = z.enum([
  'binary_missing',
  'auth_required',
  'quota_or_rate_limit',
  'timeout',
  'cancelled',
  'invalid_output',
  'unsafe_action',
  'model_unavailable',
  'git_conflict',
  'test_failed',
  'unknown_process_state',
  'internal_error',
]);
export type FailureClass = z.infer<typeof FailureClassSchema>;

export const AgentEventTypeSchema = z.enum([
  'started',
  'output',
  'progress',
  'tool_request',
  'approval_required',
  'artifact',
  'completed',
  'failed',
  'cancelled',
  'heartbeat',
]);
export type AgentEventType = z.infer<typeof AgentEventTypeSchema>;

export const ContextRecordKindSchema = z.enum([
  'requirement',
  'decision',
  'contract',
  'research',
  'test',
  'artifact',
  'note',
]);
export type ContextRecordKind = z.infer<typeof ContextRecordKindSchema>;

export const VerificationStatusSchema = z.enum(['proposed', 'verified', 'rejected', 'superseded']);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'superseded']);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalActionSchema = z.enum([
  'approve_plan',
  'dangerous_command',
  'merge_to_target',
  'push',
  'deployment',
  'reconcile_unknown_run',
]);
export type ApprovalAction = z.infer<typeof ApprovalActionSchema>;

export const MergeAttemptStatusSchema = z.enum([
  'pending',
  'merged',
  'conflict',
  'test_failed',
  'aborted',
]);
export type MergeAttemptStatus = z.infer<typeof MergeAttemptStatusSchema>;

export const PlanStatusSchema = z.enum([
  'draft',
  'critiqued',
  'approved',
  'superseded',
  'rejected',
]);
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

// ── Core payloads ──

export const AgentEventSchema = z
  .object({
    eventId: z.string().min(1),
    missionId: z.string().min(1),
    taskId: z.string().min(1),
    runId: z.string().min(1),
    sequence: z.number().int().min(0),
    type: AgentEventTypeSchema,
    timestamp: IsoDateTimeSchema,
    payload: z.record(z.string(), z.unknown()),
    providerEventId: z.string().nullable().optional(),
  })
  .strict();
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const AgentTaskSchema = z
  .object({
    taskId: z.string().min(1),
    missionId: z.string().min(1),
    planRevision: z.number().int().min(1),
    objective: z.string().min(1),
    acceptanceCriteria: z.array(z.string().min(1)).min(1),
    worktreePath: z.string().min(1),
    baseSha: GitShaSchema,
    contextPacketHash: Sha256Schema,
    dependencies: z
      .array(z.string().min(1))
      .refine((arr) => new Set(arr).size === arr.length, 'dependencies must contain unique items')
      .optional(),
    timeoutSeconds: z.number().int().min(30).max(14400),
    /** @deprecated Unused; command safety is delegated to each provider CLI permission mode. */
    allowedCommands: z.array(z.string()).optional(),
    /** Repository paths the task is expected to touch. API workers use them to pick file context. */
    fileHints: z.array(z.string()).optional(),
  })
  .strict();
export type AgentTask = z.infer<typeof AgentTaskSchema>;

export const ContextRecordSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    missionId: z.string().nullable().optional(),
    taskId: z.string().nullable().optional(),
    kind: ContextRecordKindSchema,
    title: z.string().min(1),
    revision: z.number().int().min(1),
    verificationStatus: VerificationStatusSchema,
    sha256: Sha256Schema,
    sourceEventId: z.string().nullable().optional(),
    sourceCommit: z.string().nullable().optional(),
    createdAt: IsoDateTimeSchema,
  })
  .strict();
export type ContextRecord = z.infer<typeof ContextRecordSchema>;

export const StoredContextRecordSchema = ContextRecordSchema.extend({
  bodyOrPath: z.string(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  supersededBy: z.string().nullable().optional(),
});
export type StoredContextRecord = z.infer<typeof StoredContextRecordSchema>;

export const MissionStateSchema = z.object({
  missionId: z.string().min(1),
  status: MissionStatusSchema,
  planRevision: z.number().int().min(0),
  tasks: z.array(
    z.object({
      id: z.string().min(1),
      status: TaskStatusSchema,
    }),
  ),
});
export type MissionState = z.infer<typeof MissionStateSchema>;

export const PlanTaskSchema = z
  .object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(300),
    objective: z.string().min(1).max(4000),
    dependencies: z
      .array(z.string().min(1).max(120))
      .max(100)
      .refine((arr) => new Set(arr).size === arr.length, 'dependencies must contain unique items'),
    acceptanceCriteria: z.array(z.string().min(1).max(1000)).min(1).max(50),
    fileOwnershipHints: z.array(z.string().min(1).max(400)).max(100).optional(),
    providerPreference: ProviderPreferenceSchema.optional(),
  })
  .strict();
export type PlanTask = z.infer<typeof PlanTaskSchema>;

export const PlanSchema = z
  .object({
    missionId: z.string().min(1).max(120),
    revision: z.number().int().min(1),
    summary: z.string().min(1).max(4000),
    questions: z.array(z.string().max(1000)).max(50),
    tasks: z.array(PlanTaskSchema).min(1).max(100),
  })
  .strict();
export type Plan = z.infer<typeof PlanSchema>;

// ── Domain Entities & Collaboration Payloads ────────────────────────────────

export const CritiqueFindingSchema = z.object({
  id: z.string().min(1).max(120),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  impactedTaskId: z.string().max(120).nullable(),
  evidence: z.string().min(1).max(2000),
  issue: z.string().min(1).max(1000),
  correction: z.string().min(1).max(1000),
});
export type CritiqueFinding = z.infer<typeof CritiqueFindingSchema>;

export const CritiqueReportSchema = z.object({
  criticId: z.string().min(1).max(120),
  provider: ProviderIdSchema,
  planRevision: z.number().int().min(1),
  summary: z.string().min(1).max(4000),
  findings: z.array(CritiqueFindingSchema).max(50),
  createdAt: IsoDateTimeSchema,
});
export type CritiqueReport = z.infer<typeof CritiqueReportSchema>;

export const TestEvidenceSchema = z.object({
  command: z.string().min(1).max(1000),
  exitCode: z.number().int(),
  durationMs: z.number().int().min(0),
  summary: z.string().max(4000),
});
export type TestEvidence = z.infer<typeof TestEvidenceSchema>;

export const WorkerReportSchema = z.object({
  changedPaths: z.array(z.string().max(400)).max(2000),
  commitSha: GitShaSchema.nullable(),
  testResults: z.array(TestEvidenceSchema).max(100),
  blockers: z.array(z.string().max(1000)).max(50),
  unresolvedRisks: z.array(z.string().max(1000)).max(50),
  citedPacketIds: z.array(z.string().max(120)).max(100).default([]),
  proposedContext: z
    .array(
      z.object({
        kind: ContextRecordKindSchema,
        title: z.string().min(1).max(300),
        body: z.string().min(1).max(4000),
      }),
    )
    .max(20)
    .default([]),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;

/**
 * Response format for API model workers. Models cannot run commands, so they return complete
 * file contents and Triad applies, commits, and reviews them.
 */
export const ApiWorkerResponseSchema = z.object({
  summary: z.string().max(4000).default(''),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(400),
        action: z.enum(['write', 'delete']).default('write'),
        content: z.string().max(1_000_000).optional(),
      }),
    )
    .max(60),
  blockers: z.array(z.string().max(1000)).max(50).default([]),
  unresolvedRisks: z.array(z.string().max(1000)).max(50).default([]),
  proposedContext: z
    .array(
      z.object({
        kind: ContextRecordKindSchema,
        title: z.string().min(1).max(300),
        body: z.string().min(1).max(4000),
      }),
    )
    .max(20)
    .default([]),
});
export type ApiWorkerResponse = z.infer<typeof ApiWorkerResponseSchema>;

export const LiveReviewResponseSchema = z
  .object({
    verdict: z.enum(['approve', 'reject']),
    summary: z.string().trim().min(1).max(2000),
    findings: z
      .array(
        z
          .object({
            severity: CritiqueFindingSchema.shape.severity,
            evidence: z.string().trim().min(1).max(1200),
            issue: z.string().trim().min(1).max(600),
            correction: z.string().trim().min(1).max(600),
          })
          .strict(),
      )
      .max(20),
  })
  .strict()
  .refine(
    ({ verdict, findings }) =>
      verdict === 'reject'
        ? findings.length > 0
        : findings.every(({ severity }) => severity !== 'critical' && severity !== 'high'),
    'The verdict must agree with the findings.',
  );

export const ReviewVerdictSchema = z.object({
  taskId: z.string().min(1),
  reviewer: ProviderIdSchema,
  verdict: z.enum(['approve', 'reject']),
  summary: z.string().min(1),
  findings: z.array(CritiqueFindingSchema),
  commitSha: GitShaSchema.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const CapabilityStatusSchema = z.enum([
  'available',
  'binary_missing',
  'auth_required',
  'not_configured',
  'unsupported',
  'error',
]);
export type CapabilityStatus = z.infer<typeof CapabilityStatusSchema>;

export const ProviderKindSchema = z.enum(['cli', 'api', 'mock']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const CapabilityReportSchema = z.object({
  provider: ProviderIdSchema,
  kind: ProviderKindSchema.default('cli'),
  label: z.string().optional(),
  status: CapabilityStatusSchema,
  /** CLI executable path, or the base URL for API providers. */
  binaryPath: z.string().nullable(),
  cliVersion: z.string().nullable(),
  /** Model Triad requests. `null` means the provider's own default. */
  model: z.string().nullable().default(null),
  /** Models the provider reported, when it exposes a list. */
  models: z.array(z.string()).default([]),
  supportsHeadless: z.boolean(),
  supportsJsonStream: z.boolean(),
  supportsResume: z.boolean(),
  supportsWorkdirFlag: z.boolean(),
  detectedFlags: z.array(z.string()),
  message: z.string(),
  checkedAt: IsoDateTimeSchema,
});
export type CapabilityReport = z.infer<typeof CapabilityReportSchema>;

export const ProviderTestResultSchema = z.object({
  provider: ProviderIdSchema,
  ok: z.boolean(),
  errorClass: FailureClassSchema.nullable(),
  durationMs: z.number().int().min(0),
  message: z.string(),
  checkedAt: IsoDateTimeSchema,
});
export type ProviderTestResult = z.infer<typeof ProviderTestResultSchema>;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function isPrivateIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function isIpv6Loopback(bare: string): boolean {
  if (bare === '::1') return true;
  if (/^0{1,4}(?::0{1,4}){6}:0*1$/.test(bare)) return true;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(bare);
  if (mapped?.[1]) {
    const octets = parseIpv4Octets(mapped[1]);
    return octets !== null && octets[0] === 127;
  }
  return false;
}

/** True for hosts on this machine. API keys are optional for these endpoints. */
export function isLoopbackHost(host: string): boolean {
  const h = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (h === 'localhost' || isIpv6Loopback(h)) return true;
  const octets = parseIpv4Octets(h);
  return octets !== null && octets[0] === 127;
}

/**
 * Parses an API base URL without relying on a URL global. Rejects credentials, query strings,
 * and fragments. Plain http is accepted only for loopback and private network hosts.
 */
export function parseApiBaseUrl(raw: string): { protocol: 'http' | 'https'; host: string } | null {
  const match =
    /^(https?):\/\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/[^\s?#]*)?$/.exec(
      raw.trim(),
    );
  if (!match) return null;
  const protocol = match[1] as 'http' | 'https';
  const host = (match[2] ?? '').toLowerCase();
  const bare = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!bare || bare.startsWith('.') || bare.includes('..')) return null;
  if (match[3] !== undefined) {
    const port = Number(match[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  if (/^\d+(?:\.\d+)*$/.test(bare) && !parseIpv4Octets(bare)) return null;
  if (protocol === 'http' && !isLoopbackHost(bare) && !isPrivateIpv4(bare)) return null;
  return { protocol, host };
}

// eslint-disable-next-line no-control-regex
const NO_NULL_OR_CTRL = /^[^\x00-\x1F\x7F]*$/;

export const CliProviderConfigSchema = z
  .object({
    id: ProviderIdSchema.refine((id) => id !== 'mock' && id !== 'auto', 'Reserved provider id.'),
    type: z.literal('cli'),
    // Older configs use the built-in id as the adapter kind.
    adapter: z.enum(CLI_ADAPTER_KINDS).optional(),
    label: z.string().trim().max(60).regex(NO_NULL_OR_CTRL, 'Invalid characters.').optional(),
    codexHome: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(NO_NULL_OR_CTRL, 'Invalid path characters.')
      .optional(),
    claudeHome: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(NO_NULL_OR_CTRL, 'Invalid path characters.')
      .optional(),
    antigravityHome: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(NO_NULL_OR_CTRL, 'Invalid path characters.')
      .optional(),
    accountName: z
      .string()
      .trim()
      .min(1)
      .max(254)
      .regex(NO_NULL_OR_CTRL, 'Invalid characters.')
      .optional(),
    binary: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(NO_NULL_OR_CTRL, 'Invalid executable characters.'),
    /** Optional model override passed to the CLI. Empty uses the CLI's own default. */
    model: z
      .string()
      .trim()
      .max(200)
      .regex(NO_NULL_OR_CTRL, 'Invalid model characters.')
      .refine((model) => !model.startsWith('-'), 'A CLI model must not start with a dash.')
      .default(''),
    enabled: z.boolean(),
  })
  .strict();
export type CliProviderConfig = z.infer<typeof CliProviderConfigSchema>;

export const ApiProtocolSchema = z.enum(['openai', 'anthropic']);
export type ApiProtocol = z.infer<typeof ApiProtocolSchema>;

export const ApiProviderConfigSchema = z
  .object({
    id: ProviderIdSchema.refine(
      (id) => !RESERVED_PROVIDER_IDS.includes(id),
      'This id is reserved for a built-in provider.',
    ),
    type: z.literal('api'),
    label: z.string().trim().min(1).max(60).regex(NO_NULL_OR_CTRL, 'Invalid characters.'),
    /** `openai` covers any OpenAI-compatible Chat Completions server, including local ones. */
    protocol: ApiProtocolSchema,
    baseUrl: z
      .string()
      .trim()
      .max(1000)
      .refine(
        (url) => parseApiBaseUrl(url) !== null,
        'Use an https URL, or http only for localhost and private network addresses.',
      ),
    model: z.string().trim().max(200).regex(NO_NULL_OR_CTRL, 'Invalid characters.').default(''),
    /** Environment variable that holds the API key. A key stored in Settings takes precedence. */
    apiKeyEnv: z
      .string()
      .trim()
      .regex(/^(?:[A-Za-z_][A-Za-z0-9_]{0,63})?$/, 'Use a valid environment variable name.')
      .default(''),
    /** Output limit sent to Anthropic-protocol endpoints, which require one. */
    maxOutputTokens: z.number().int().min(256).max(200_000).default(16_384),
    enabled: z.boolean(),
  })
  .strict();
export type ApiProviderConfig = z.infer<typeof ApiProviderConfigSchema>;

export const ProviderConfigSchema = z.preprocess(
  // Configs written before API providers existed have no `type`.
  (value) =>
    value !== null && typeof value === 'object' && !('type' in value)
      ? { ...(value as Record<string, unknown>), type: 'cli' }
      : value,
  z
    .discriminatedUnion('type', [CliProviderConfigSchema, ApiProviderConfigSchema])
    .superRefine((provider, ctx) => {
      if (provider.type !== 'cli') return;
      const adapter = provider.adapter ?? CLI_PROVIDER_IDS.find((id) => id === provider.id);
      if (
        !adapter ||
        (CLI_PROVIDER_IDS.some((id) => id === provider.id) && adapter !== provider.id)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['adapter'],
          message: 'Select the CLI adapter for this profile.',
        });
      }
      if (adapter === 'claude' && provider.id !== 'claude' && !provider.claudeHome) {
        ctx.addIssue({
          code: 'custom',
          path: ['claudeHome'],
          message: 'Choose a separate directory for this Claude account.',
        });
      }
      if (adapter === 'codex' && provider.id !== 'codex' && !provider.codexHome) {
        ctx.addIssue({
          code: 'custom',
          path: ['codexHome'],
          message: 'Enter the absolute CODEX_HOME for this Codex profile.',
        });
      }
    }),
);
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export function subscriptionVendor(provider: ProviderConfig): SubscriptionVendor | null {
  if (provider.type !== 'cli') return null;
  const kind = provider.adapter ?? provider.id;
  return kind === 'gemini'
    ? 'antigravity'
    : (SUBSCRIPTION_VENDORS.find((vendor) => vendor === kind) ?? null);
}

export const TriadConfigSchema = z
  .object({
    appName: z.literal('Triad').default('Triad'),
    mode: z.literal('local-first').default('local-first'),
    executionMode: z.enum(['live', 'mock']).default('live'),
    providers: z
      .array(ProviderConfigSchema)
      .max(32)
      .superRefine((providers, ctx) => {
        const seen = new Set<string>();
        const counts = new Map<SubscriptionVendor, number>();
        let sharedAntigravity = false;
        providers.forEach((p, index) => {
          if (seen.has(p.id)) {
            ctx.addIssue({
              code: 'custom',
              path: [index, 'id'],
              message: `Duplicate provider id "${p.id}".`,
            });
          }
          seen.add(p.id);
          // Keep legacy default slots usable alongside dedicated sign-ins. Their stock entries
          // have no profile label or account directory and do not represent a stored account.
          if (p.type === 'cli' && p.adapter === 'antigravity' && !p.antigravityHome) {
            if (sharedAntigravity)
              ctx.addIssue({
                code: 'custom',
                path: [index, 'id'],
                message: 'Additional Antigravity accounts need separate profile directories.',
              });
            sharedAntigravity = true;
          }
          const parsedHost =
            p.type === 'api'
              ? parseApiBaseUrl(p.baseUrl)?.host.toLowerCase().replace(/\.$/, '')
              : undefined;
          const googleApi = parsedHost === 'generativelanguage.googleapis.com';
          const vendor = googleApi ? 'antigravity' : subscriptionVendor(p);
          if (!vendor || (p.type === 'cli' && !p.adapter && !p.codexHome && !p.claudeHome)) return;
          const count = (counts.get(vendor) ?? 0) + 1;
          counts.set(vendor, count);
          if (count > MAX_PROVIDER_ACCOUNTS) {
            ctx.addIssue({
              code: 'custom',
              path: [index, 'id'],
              message: 'A provider can have at most seven saved account profiles.',
            });
          }
        });
      })
      .default([
        { id: 'codex', type: 'cli', binary: 'codex', model: '', enabled: true },
        { id: 'claude', type: 'cli', binary: 'claude', model: '', enabled: true },
        { id: 'gemini', type: 'cli', binary: 'gemini', model: '', enabled: true },
      ]),
    limits: z
      .object({
        maxConcurrentRuns: z.number().int().min(1).max(MAX_MISSION_WORKERS).default(3),
        maxCritiqueRounds: z.number().int().min(0).max(5).default(2),
        maxFixAttempts: z.number().int().min(0).max(5).default(2),
        runTimeoutSeconds: z.number().int().min(30).max(14400).default(1800),
        maxContextChars: z.number().int().min(2000).max(200000).default(50000),
        maxLogBytesPerRun: z.number().int().min(10000).max(50_000_000).default(5_000_000),
        logRetentionDays: z.number().int().min(1).max(365).default(7),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type TriadConfig = z.infer<typeof TriadConfigSchema>;

// ── Entities returned by IPC & Storage ──────────────────────────────────────

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  repoPath: z.string().min(1),
  // An empty string represents a folder without a Git commit to use for worktrees.
  defaultBranch: z.string(),
  createdAt: IsoDateTimeSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

export const MissionProvidersSchema = z
  .object({
    workerIds: z.array(ProviderIdSchema).min(1).max(MAX_MISSION_WORKERS),
    reviewerId: ProviderIdSchema.nullable(),
    maxParallel: z.number().int().min(1).max(MAX_MISSION_WORKERS).optional(),
    allocation: z.enum(['balanced', 'planner']).optional(),
  })
  .strict()
  .refine(
    ({ workerIds, reviewerId }) =>
      new Set(workerIds).size === workerIds.length &&
      (!reviewerId || !workerIds.includes(reviewerId)),
    'Select distinct workers and a separate reviewer.',
  );
export type MissionProviders = z.infer<typeof MissionProvidersSchema>;

export const MissionSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  prompt: z.string().min(1).max(20_000),
  providers: MissionProvidersSchema.nullable().optional(),
  status: MissionStatusSchema,
  approvedPlanRevision: z.number().int().min(0),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Mission = z.infer<typeof MissionSchema>;

export const PlanRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  revision: z.number().int().min(1),
  markdown: z.string(),
  planJson: PlanSchema,
  critiques: z.array(CritiqueReportSchema),
  status: PlanStatusSchema,
  createdAt: IsoDateTimeSchema,
});
export type PlanRecord = z.infer<typeof PlanRecordSchema>;

export const TaskRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  acceptanceCriteria: z.array(z.string()),
  fileOwnershipHints: z.array(z.string()),
  status: TaskStatusSchema,
  priority: z.number().int(),
  providerPreference: ProviderPreferenceSchema,
  branch: z.string().nullable(),
  worktreePath: z.string().nullable(),
  baseSha: z.string().nullable(),
  dependencies: z.array(z.string()),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const TaskAttemptRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  attemptNo: z.number().int().min(1),
  adapter: ProviderIdSchema,
  providerSessionId: z.string().nullable(),
  pid: z.number().int().nullable(),
  status: RunStatusSchema,
  startedAt: IsoDateTimeSchema,
  endedAt: IsoDateTimeSchema.nullable(),
  exitCode: z.number().int().nullable(),
  errorClass: FailureClassSchema.nullable(),
  idempotencyKey: z.string().min(1),
});
export type TaskAttemptRecord = z.infer<typeof TaskAttemptRecordSchema>;

export const EventRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  sequence: z.number().int().min(1),
  type: z.string().min(1),
  actor: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTimeSchema,
});
export type EventRecord = z.infer<typeof EventRecordSchema>;

export const DecisionRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  key: z.string().min(1),
  question: z.string().min(1),
  choice: z.string().min(1),
  rationale: z.string().min(1),
  approver: z.string().min(1),
  revision: z.number().int().min(1),
  createdAt: IsoDateTimeSchema,
});
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

export const ApprovalRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  taskId: z.string().nullable(),
  action: ApprovalActionSchema,
  status: ApprovalStatusSchema,
  requestedAt: IsoDateTimeSchema,
  resolvedAt: IsoDateTimeSchema.nullable(),
  actor: z.string().nullable(),
  evidence: z.record(z.string(), z.unknown()),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const MergeAttemptRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  integrationShaBefore: z.string(),
  taskSha: z.string(),
  status: MergeAttemptStatusSchema,
  conflictFiles: z.array(z.string()),
  testResult: TestEvidenceSchema.nullable(),
  integrationShaAfter: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type MergeAttemptRecord = z.infer<typeof MergeAttemptRecordSchema>;

export const ArtifactRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  type: z.string().min(1),
  path: z.string().min(1),
  sha256: Sha256Schema,
  sourceCommit: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const MergePreviewSchema = z.object({
  taskId: z.string().min(1),
  branch: z.string().min(1),
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
  targetBranch: z.string().min(1),
  targetHeadSha: z.string().min(1),
  changedFiles: z.array(z.string()),
  diffStat: z.string(),
  diffPreview: z.string(),
  hasConflicts: z.boolean(),
  conflictFiles: z.array(z.string()),
  targetDrifted: z.boolean(),
});
export type MergePreview = z.infer<typeof MergePreviewSchema>;

export const MergeResultSchema = z.object({
  attempt: MergeAttemptRecordSchema,
  merged: z.boolean(),
  conflictFiles: z.array(z.string()),
  newTargetSha: z.string().nullable(),
  message: z.string(),
});
export type MergeResult = z.infer<typeof MergeResultSchema>;

export const MissionDetailSchema = z.object({
  mission: MissionSchema,
  plans: z.array(PlanRecordSchema),
  tasks: z.array(TaskRecordSchema),
  attempts: z.array(TaskAttemptRecordSchema),
  approvals: z.array(ApprovalRecordSchema),
  decisions: z.array(DecisionRecordSchema),
  contextRecords: z.array(StoredContextRecordSchema),
  artifacts: z.array(ArtifactRecordSchema),
  mergeAttempts: z.array(MergeAttemptRecordSchema),
  recentEvents: z.array(EventRecordSchema),
});
export type MissionDetail = z.infer<typeof MissionDetailSchema>;

const DistributionSchema = z.object({
  count: z.number().int().min(0),
  mean: z.number().min(0).nullable(),
  p50: z.number().min(0).nullable(),
  p95: z.number().min(0).nullable(),
  max: z.number().min(0).nullable(),
});
export type MetricDistribution = z.infer<typeof DistributionSchema>;

/** Local, observed metrics only. No token or cost estimates. */
export const MissionMetricsSchema = z.object({
  missionId: z.string().min(1),
  computedAt: IsoDateTimeSchema,
  tasks: z.object({
    total: z.number().int().min(0),
    done: z.number().int().min(0),
    failed: z.number().int().min(0),
    blocked: z.number().int().min(0),
  }),
  attempts: z.object({
    total: z.number().int().min(0),
    retries: z.number().int().min(0),
    byStatus: z.record(z.string(), z.number().int().min(0)),
    byErrorClass: z.record(z.string(), z.number().int().min(0)),
  }),
  taskDurationMs: DistributionSchema,
  verification: z.object({
    mergeAttempts: z.number().int().min(0),
    merged: z.number().int().min(0),
    testFailed: z.number().int().min(0),
    conflicts: z.number().int().min(0),
    passRate: z.number().min(0).max(1).nullable(),
  }),
  contextPacketChars: DistributionSchema,
  providerAvailability: z.array(
    z.object({
      provider: ProviderIdSchema,
      status: CapabilityStatusSchema,
      checkedAt: IsoDateTimeSchema,
    }),
  ),
});
export type MissionMetrics = z.infer<typeof MissionMetricsSchema>;

export const ExportLocationSchema = z.object({
  path: z.string().min(1),
  format: z.enum(['json', 'md']),
  sha256: Sha256Schema,
  exportedAt: IsoDateTimeSchema,
});
export type ExportLocation = z.infer<typeof ExportLocationSchema>;
