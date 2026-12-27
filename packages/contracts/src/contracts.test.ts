import { describe, expect, it } from 'vitest';
import {
  AgentEventSchema,
  AgentTaskSchema,
  ContextRecordSchema,
  MissionStateSchema,
  MissionProvidersSchema,
  PlanSchema,
  TriadConfigSchema,
  createStreamingLineSanitizer,
  isLoopbackHost,
  isProtectedPath,
  normalizeOwnershipHint,
  normalizeWorkerPath,
  ownershipHintsOverlap,
  parseApiBaseUrl,
  redactPayloadSecrets,
  redactSecrets,
  sanitizeStreamText,
  sanitizeUnknownPayload,
  stripTerminalEscapes,
} from './index.js';

const VALID_SHA256 = 'a'.repeat(64);
const VALID_GIT_SHA = 'b'.repeat(40);
const NOW = '2026-11-18T10:00:00.000Z';

describe('contracts schemas', () => {
  it('accepts seven distinct subscription profiles and rejects an eighth', () => {
    const providers = Array.from({ length: 8 }, (_, i) => ({
      id: 'codex-account-' + i,
      type: 'cli',
      adapter: 'codex',
      codexHome: '/local/codex-' + i,
      enabled: true,
      binary: 'codex',
    }));
    expect(TriadConfigSchema.safeParse({ providers: providers.slice(0, 7) }).success).toBe(true);
    expect(TriadConfigSchema.safeParse({ providers }).success).toBe(false);
    expect(
      TriadConfigSchema.safeParse({
        providers: [1, 2].map((i) => ({
          id: 'agy-' + i,
          type: 'cli',
          adapter: 'antigravity',
          enabled: true,
          binary: 'agy',
        })),
      }).success,
    ).toBe(false);
    expect(
      TriadConfigSchema.safeParse({
        providers: [1, 2].map((i) => ({
          id: 'agy-' + i,
          type: 'cli',
          adapter: 'antigravity',
          antigravityHome: '/local/agy-' + i,
          enabled: true,
          binary: 'agy',
        })),
      }).success,
    ).toBe(true);
  });

  it('validates variable mission teams and keeps the reviewer out of the worker pool', () => {
    const workerIds = Array.from({ length: 6 }, (_, i) => 'worker-' + i);
    expect(
      MissionProvidersSchema.safeParse({ workerIds, reviewerId: 'reviewer', maxParallel: 4 })
        .success,
    ).toBe(true);
    expect(
      MissionProvidersSchema.safeParse({ workerIds: ['worker'], reviewerId: null }).success,
    ).toBe(true);
    expect(MissionProvidersSchema.safeParse({ workerIds, reviewerId: workerIds[0] }).success).toBe(
      false,
    );
    expect(
      MissionProvidersSchema.safeParse({ workerIds: ['worker', 'worker'], reviewerId: null })
        .success,
    ).toBe(false);
  });
  it('validates AgentEvent strictly per agent-event.schema.json', () => {
    const valid = {
      eventId: 'evt-1',
      missionId: 'mis-1',
      taskId: 'task-1',
      runId: 'run-1',
      sequence: 0,
      type: 'started' as const,
      timestamp: NOW,
      payload: { provider: 'codex' },
      providerEventId: null,
    };
    expect(AgentEventSchema.parse(valid)).toEqual(valid);

    expect(() => AgentEventSchema.parse({ ...valid, unexpectedField: true })).toThrow();
    expect(() => AgentEventSchema.parse({ ...valid, sequence: -1 })).toThrow();
  });

  it('validates AgentTask strictly per agent-task.schema.json', () => {
    const valid = {
      taskId: 'T1',
      missionId: 'mis-1',
      planRevision: 1,
      objective: 'Create contract schema',
      acceptanceCriteria: ['Schema validates fixtures'],
      worktreePath: 'X:/repo/.triad/worktrees/T1',
      baseSha: VALID_GIT_SHA,
      contextPacketHash: VALID_SHA256,
      dependencies: [],
      timeoutSeconds: 600,
      allowedCommands: ['pnpm test'],
    };
    expect(AgentTaskSchema.parse(valid)).toEqual(valid);

    expect(() => AgentTaskSchema.parse({ ...valid, timeoutSeconds: 10 })).toThrow();
    expect(() => AgentTaskSchema.parse({ ...valid, baseSha: 'not-a-sha' })).toThrow();
    expect(() => AgentTaskSchema.parse({ ...valid, dependencies: ['T0', 'T0'] })).toThrow();
  });

  it('validates ContextRecord strictly per context-record.schema.json', () => {
    const valid = {
      id: 'ctx-1',
      projectId: 'proj-1',
      missionId: 'mis-1',
      taskId: null,
      kind: 'decision' as const,
      title: 'Use SQLite WAL',
      revision: 1,
      verificationStatus: 'verified' as const,
      sha256: VALID_SHA256,
      sourceEventId: 'evt-1',
      sourceCommit: VALID_GIT_SHA,
      createdAt: NOW,
    };
    expect(ContextRecordSchema.parse(valid)).toEqual(valid);
    expect(() => ContextRecordSchema.parse({ ...valid, sha256: 'short' })).toThrow();
  });

  it('validates Plan strictly per plan.schema.json', () => {
    const valid = {
      missionId: 'mis-1',
      revision: 1,
      summary: 'Build task tracker',
      questions: [],
      tasks: [
        {
          id: 'T1',
          title: 'Schema',
          objective: 'Create SQLite schema',
          dependencies: [],
          acceptanceCriteria: ['Migrations run cleanly'],
          fileOwnershipHints: ['packages/storage/src/schema.ts'],
          providerPreference: 'codex' as const,
        },
      ],
    };
    expect(PlanSchema.parse(valid)).toEqual(valid);
    expect(() => PlanSchema.parse({ ...valid, tasks: [] })).toThrow();
  });

  it('validates MissionState and TriadConfig defaults', () => {
    const state = MissionStateSchema.parse({
      missionId: 'mis-1',
      status: 'executing',
      planRevision: 2,
      tasks: [{ id: 'T1', status: 'running' }],
    });
    expect(state.status).toBe('executing');

    const cfg = TriadConfigSchema.parse({});
    expect(cfg.limits.maxConcurrentRuns).toBe(3);
  });
});

describe('provider configuration', () => {
  const api = {
    id: 'ollama',
    type: 'api',
    label: 'Ollama',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'llama3.2',
    enabled: true,
  };

  it('reads configs written before API providers existed', () => {
    const cfg = TriadConfigSchema.parse({
      providers: [{ id: 'codex', binary: 'codex', enabled: true }],
    });
    expect(cfg.providers).toEqual([
      { id: 'codex', type: 'cli', binary: 'codex', model: '', enabled: true },
    ]);
  });

  it('accepts any mix of CLI, hosted API, and local providers', () => {
    const cfg = TriadConfigSchema.parse({
      providers: [
        { id: 'gemini', type: 'cli', binary: 'gemini', model: 'gemini-test', enabled: true },
        api,
        {
          ...api,
          id: 'anthropic',
          label: 'Anthropic',
          protocol: 'anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
        },
        { ...api, id: 'lan-vllm', baseUrl: 'http://192.168.1.20:8000/v1' },
      ],
    });
    expect(cfg.providers.map((p) => p.id)).toEqual(['gemini', 'ollama', 'anthropic', 'lan-vllm']);
    expect(TriadConfigSchema.parse({ providers: [] }).providers).toEqual([]);
  });

  it('rejects reserved and duplicate ids, plain http to public hosts, and bad env names', () => {
    for (const providers of [
      [{ ...api, id: 'codex' }],
      [{ ...api, id: 'auto' }],
      [api, { ...api }],
      [{ ...api, id: 'remote', baseUrl: 'http://api.example.com/v1' }],
      [{ ...api, id: 'cred', baseUrl: 'https://user:pass@api.example.com/v1' }],
      [{ ...api, apiKeyEnv: 'BAD-NAME' }],
      [{ ...api, id: 'Upper' }],
    ]) {
      expect(TriadConfigSchema.safeParse({ providers }).success, JSON.stringify(providers)).toBe(
        false,
      );
    }
  });

  it('normalizes worker paths and rejects escapes and protected files', () => {
    expect(normalizeWorkerPath('src\\app.ts')).toBe('src/app.ts');
    expect(normalizeWorkerPath('./docs/./guide.md')).toBe('docs/guide.md');
    expect(normalizeWorkerPath('src/console.ts')).toBe('src/console.ts');
    expect(normalizeWorkerPath('docs/com10.txt')).toBe('docs/com10.txt');
    expect(normalizeWorkerPath('src/conout-helper.ts')).toBe('src/conout-helper.ts');
    expect(normalizeWorkerPath('src/normal name.txt')).toBe('src/normal name.txt');
    for (const bad of [
      '../x',
      '/etc/passwd',
      'C:/x',
      'a/../../b',
      '.git/config',
      '.env',
      'config/.env.local',
      '.triad/x',
      'id_rsa',
      'nul.',
      'NUL',
      'src/CON.txt',
      'aux.json',
      'PRN',
      'COM1.log',
      'dir/LPT9',
      'COM¹.txt',
      'LPT²',
      'dir/NUL/file.ts',
      'CONIN$',
      'dir/conout$',
      'NUL .txt',
      'src/COM1  .log',
      'LPT³.txt',
      'a /b',
      '',
    ]) {
      expect(normalizeWorkerPath(bad), bad).toBeNull();
    }
  });
});

describe('sanitization & secret redaction', () => {
  it('strips ANSI CSI/OSC escape sequences and control characters', () => {
    const malicious = '\x1b[31mERROR\x1b[0m \x1b]0;pwned-title\x07hello\x00world\nline2';
    expect(stripTerminalEscapes(malicious)).toBe('ERROR helloworld\nline2');
  });

  it('redacts fixture provider keys, tokens, and private keys', () => {
    const privateKeyLabel = 'RSA PRIVATE KEY';
    const sample = [
      `OPENAI=sk-proj-${'X'.repeat(32)}`,
      `ANTHROPIC=sk-ant-api03-${'X'.repeat(26)}`,
      `GOOGLE=AIza${'X'.repeat(35)}`,
      `GH=ghp_${'X'.repeat(36)}`,
      `Authorization: Bearer ${'X'.repeat(24)}`,
      `-----BEGIN ${privateKeyLabel}-----\nsynthetic-key-data\n-----END ${privateKeyLabel}-----`,
      'TEST_API_KEY=fixture-secret-value',
    ].join('\n');

    expect(redactSecrets(sample)).toBe(
      [
        'OPENAI=[REDACTED:OPENAI_KEY]',
        'ANTHROPIC=[REDACTED:ANTHROPIC_KEY]',
        'GOOGLE=[REDACTED:GOOGLE_API_KEY]',
        'GH=[REDACTED:GITHUB_TOKEN]',
        'Authorization: Bearer [REDACTED:BEARER_TOKEN]',
        '[REDACTED:PRIVATE_KEY]',
        'TEST_API_KEY=[REDACTED:SECRET]',
      ].join('\n'),
    );
  });

  it('sanitizes nested objects and redacts sensitive keys', () => {
    const cleaned = sanitizeUnknownPayload({
      text: '\x1b[32mok\x1b[0m',
      apiKey: 'should-never-leak',
      nested: { authToken: 'secret', info: 'Bearer abcdefghijklmnopqrstuvwxyz' },
    }) as Record<string, unknown>;

    expect(cleaned.text).toBe('ok');
    expect(cleaned.apiKey).toBe('[REDACTED:FIELD]');
    expect((cleaned.nested as Record<string, unknown>).authToken).toBe('[REDACTED:FIELD]');
    expect((cleaned.nested as Record<string, unknown>).info).toContain('[REDACTED:BEARER_TOKEN]');
  });

  it('truncates oversized stream output cleanly', () => {
    const out = sanitizeStreamText('x'.repeat(200), 50);
    expect(out).toContain('[truncated 150 chars]');
  });

  it('checks Windows stream and trailing path aliases without changing ordinary names', () => {
    expect(isProtectedPath('config/.aws . /credentials. . :stream')).toBe(true);
    expect(isProtectedPath('config/.npmrc. . :stream')).toBe(true);
    expect(isProtectedPath('config/.npmrc.backup')).toBe(false);
    expect(isProtectedPath('file.name.with.spaces .txt')).toBe(false);
  });

  it('compares ownership hints by directory boundary, independently of path spelling', () => {
    const folder = normalizeOwnershipHint('  ./SRC\\.\\api/// ');
    expect(folder).toBe('src/api');
    expect(ownershipHintsOverlap(folder, 'src/api/users.ts')).toBe(true);
    expect(ownershipHintsOverlap('src/api/users.ts', folder)).toBe(true);
    expect(ownershipHintsOverlap(folder, 'src/apis')).toBe(false);
    expect(ownershipHintsOverlap(folder, normalizeOwnershipHint('././'))).toBe(false);
  });

  it('hardens protected path checks, 8.3/bidi rejection, URL validation, and streaming redaction', () => {
    for (const p of [
      '.env.',
      '.env ',
      '.env::$DATA',
      '.envrc',
      '.git//config',
      '.git/hooks/pre-commit',
      '.triad/triad.db',
      '.gitattributes',
      '.gitmodules',
      '.npmrc ',
      '.kube/config',
      'certs/server.pem',
      'keys/app.key',
    ]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
    for (const bad of [
      'GIT~1/config',
      'ENV~1',
      'src/file.ts ',
      'a\u202Eb.ts',
      'CLOCK$',
      'a\x7Fb',
    ]) {
      expect(normalizeWorkerPath(bad), bad).toBeNull();
    }

    expect(parseApiBaseUrl('http://127.999.999.999/v1')).toBeNull();
    expect(parseApiBaseUrl('https://api.example.com:0/v1')).toBeNull();
    expect(isLoopbackHost('[0:0:0:0:0:0:0:1]')).toBe(true);
    expect(isLoopbackHost('[::ffff:127.0.0.1]')).toBe(true);
    expect(TriadConfigSchema.safeParse({ extraUnknown: true }).success).toBe(false);

    // Case-insensitive Google 7-account cap
    const googleProviders = Array.from({ length: 8 }, (_, i) => ({
      id: `gem-${i}`,
      type: 'api' as const,
      label: `Gemini ${i}`,
      protocol: 'openai' as const,
      baseUrl: 'https://GENERATIVELANGUAGE.GOOGLEAPIS.COM/v1beta/openai',
      model: 'gemini-test',
      enabled: true,
    }));
    expect(TriadConfigSchema.safeParse({ providers: googleProviders }).success).toBe(false);

    // Streaming PEM redaction across lines
    const sanitizeLine = createStreamingLineSanitizer();
    const label = 'RSA PRIVATE KEY';
    expect(sanitizeLine(`-----BEGIN ${label}-----`)).toBe('[REDACTED:PRIVATE_KEY]');
    expect(sanitizeLine('synthetic-secret-body-line-1')).toBe('[REDACTED:PRIVATE_KEY]');
    expect(sanitizeLine(`-----END ${label}-----`)).toBe('[REDACTED:PRIVATE_KEY]');
    expect(sanitizeLine('normal output')).toBe('normal output');

    // JSON/header/URL credentials and export-safe redaction without truncation
    expect(redactSecrets('{"api_key":"secret-value-12345"}')).toContain('[REDACTED:SECRET]');
    expect(redactSecrets('X-API-Key: secret-value-12345')).toContain('[REDACTED:SECRET]');
    expect(redactSecrets('postgres://alice:supersecret@db.local/app')).toContain(
      '[REDACTED:SECRET]',
    );
    const largeArr = Array.from({ length: 250 }, (_, i) => i);
    const redactedExport = redactPayloadSecrets({
      maxOutputTokens: 16384,
      items: largeArr,
      big: 'a'.repeat(18_000),
      apiKey: 'should-redact',
    }) as Record<string, unknown>;
    expect(redactedExport.maxOutputTokens).toBe(16384);
    expect((redactedExport.items as number[]).length).toBe(250);
    expect((redactedExport.big as string).length).toBe(18_000);
    expect(redactedExport.apiKey).toBe('[REDACTED:FIELD]');

    // __proto__ must not pollute Object.prototype
    const protoInput = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as unknown;
    const protoOut = sanitizeUnknownPayload(protoInput) as Record<string, unknown>;
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(protoOut.ok).toBe(1);
  });
});
