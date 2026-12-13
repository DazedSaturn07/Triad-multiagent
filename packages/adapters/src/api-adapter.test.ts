import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkerReportSchema, type AgentEvent, type AgentTask } from '@triad/contracts';
import { ApiModelAdapter, ANTHROPIC_API_VERSION, type ApiModelAdapterOptions } from './index.js';

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown> | null;
}

type Handler = (req: Captured, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;
let requests: Captured[];
let workDir: string;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function chat(content: string, finishReason = 'stop') {
  return { choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }] };
}

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    taskId: 'T1',
    missionId: 'M1',
    planRevision: 1,
    objective: 'Add a greeting module',
    acceptanceCriteria: ['Module exports greet()'],
    worktreePath: workDir,
    baseSha: 'a'.repeat(40),
    contextPacketHash: 'b'.repeat(64),
    timeoutSeconds: 30,
    ...overrides,
  };
}

function adapter(overrides: Partial<ApiModelAdapterOptions> = {}): ApiModelAdapter {
  return new ApiModelAdapter({
    id: 'local-test',
    label: 'Local test',
    protocol: 'openai',
    baseUrl: `${baseUrl}/v1/`,
    model: 'test-model',
    ...overrides,
  });
}

async function run(
  a: ApiModelAdapter,
  readOnly: boolean,
  t: AgentTask = task(),
): Promise<{
  outcome: Awaited<ReturnType<Awaited<ReturnType<ApiModelAdapter['start']>>['done']>>;
  events: AgentEvent[];
}> {
  const events: AgentEvent[] = [];
  const handle = await a.start(
    { runId: `run-${Math.random()}`, task: t, prompt: 'Do the task.', readOnly },
    (e) => events.push(e),
  );
  return { outcome: await handle.done, events };
}

beforeEach(async () => {
  requests = [];
  handler = (_req, res) => json(res, 500, { error: { message: 'no handler' } });
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const captured: Captured = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  workDir = mkdtempSync(join(tmpdir(), 'triad-api-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workDir });
  mkdirSync(join(workDir, 'src'));
  writeFileSync(join(workDir, 'src', 'existing.ts'), 'export const existing = 1;\n');
  writeFileSync(join(workDir, 'README.md'), '# Fixture\n');
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(workDir, { recursive: true, force: true });
});

describe('ApiModelAdapter probe', () => {
  it('rejects redirects before sending credentials or prompts to another path', async () => {
    handler = (_req, res) => {
      res.writeHead(307, { location: '/redirect-target' });
      res.end();
    };
    const provider = adapter({ getStoredKey: () => 'test-key' });
    expect((await provider.probe()).status).toBe('error');
    expect((await run(provider, true)).outcome.status).toBe('failed');
    expect(requests.map((req) => req.url)).toEqual(['/v1/models', '/v1/chat/completions']);
  });

  it('lists models from an OpenAI-compatible endpoint and reports available', async () => {
    handler = (req, res) => json(res, 200, { data: [{ id: 'other' }, { id: 'test-model' }] });
    const report = await adapter({ getStoredKey: () => 'sk-local-test-key-123' }).probe();
    expect(report.status).toBe('available');
    expect(report.kind).toBe('api');
    expect(report.models).toEqual(['other', 'test-model']);
    expect(requests[0]?.url).toBe('/v1/models');
    expect(requests[0]?.headers.authorization).toBe('Bearer sk-local-test-key-123');
  });

  it('asks for a model when none is configured', async () => {
    handler = (_req, res) => json(res, 200, { data: [{ id: 'llama3.2:latest' }] });
    const report = await adapter({ model: '' }).probe();
    expect(report.status).toBe('not_configured');
    expect(report.models).toEqual(['llama3.2:latest']);
  });

  it('maps 401 to auth_required and 404 to a base URL hint', async () => {
    handler = (_req, res) => json(res, 401, { error: { message: 'bad key' } });
    expect((await adapter().probe()).status).toBe('auth_required');
    handler = (_req, res) => json(res, 404, { error: 'not found' });
    const notFound = await adapter().probe();
    expect(notFound.status).toBe('error');
    expect(notFound.message).toMatch(/base URL/);
  });

  it('requires a key for remote endpoints without making a request', async () => {
    const report = await adapter({
      baseUrl: 'https://api.example.invalid/v1',
      apiKeyEnv: 'TRIAD_TEST_UNSET_KEY',
    }).probe();
    expect(report.status).toBe('auth_required');
    expect(report.message).toContain('TRIAD_TEST_UNSET_KEY');
    expect(requests).toHaveLength(0);
  });

  it('reports an unreachable local server', async () => {
    const report = await adapter({
      baseUrl: 'http://127.0.0.1:9/v1',
      probeTimeoutMs: 3000,
    }).probe();
    expect(report.status).toBe('error');
    expect(report.message).toMatch(/Cannot reach|No response/);
  });

  it('sends Anthropic headers and paginates the model list', async () => {
    handler = (_req, res) => json(res, 200, { data: [{ id: 'claude-test' }], has_more: false });
    const report = await adapter({
      protocol: 'anthropic',
      model: 'claude-test',
      getStoredKey: () => 'test-api-key',
    }).probe();
    expect(report.status).toBe('available');
    expect(requests[0]?.url).toBe('/v1/models?limit=1000');
    expect(requests[0]?.headers['x-api-key']).toBe('test-api-key');
    expect(requests[0]?.headers['anthropic-version']).toBe(ANTHROPIC_API_VERSION);
    expect(requests[0]?.headers.authorization).toBeUndefined();
  });
});

describe('ApiModelAdapter runs', () => {
  it('returns read-only text and omits token limits and sampling parameters', async () => {
    handler = (_req, res) => json(res, 200, chat('TRIAD_OK'));
    const { outcome } = await run(adapter(), true);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.finalText).toBe('TRIAD_OK');
    const body = requests[0]?.body ?? {};
    expect(requests[0]?.url).toBe('/v1/chat/completions');
    expect(body.model).toBe('test-model');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('prefers a stored key over the environment variable', async () => {
    process.env.TRIAD_TEST_ENV_KEY = 'env-key-0000000000';
    try {
      handler = (_req, res) => json(res, 200, chat('ok'));
      await run(
        adapter({ apiKeyEnv: 'TRIAD_TEST_ENV_KEY', getStoredKey: () => 'stored-key-1111111' }),
        true,
      );
      expect(requests[0]?.headers.authorization).toBe('Bearer stored-key-1111111');
      await run(adapter({ apiKeyEnv: 'TRIAD_TEST_ENV_KEY' }), true);
      expect(requests[1]?.headers.authorization).toBe('Bearer env-key-0000000000');
    } finally {
      delete process.env.TRIAD_TEST_ENV_KEY;
    }
  });

  it('writes the returned files and reports them without inventing test results', async () => {
    const edits = {
      summary: 'Added greet',
      files: [
        { path: 'src/greet.ts', action: 'write', content: 'export const greet = () => "hi";\n' },
        { path: 'src/existing.ts', action: 'delete' },
      ],
      proposedContext: [{ kind: 'note', title: 'Greeting', body: 'greet() returns hi' }],
    };
    handler = (_req, res) => json(res, 200, chat('```json\n' + JSON.stringify(edits) + '\n```'));
    const { outcome, events } = await run(adapter(), false, task({ fileHints: ['src'] }));

    expect(outcome.status).toBe('succeeded');
    expect(readFileSync(join(workDir, 'src', 'greet.ts'), 'utf8')).toContain('greet');
    expect(existsSync(join(workDir, 'src', 'existing.ts'))).toBe(false);
    const report = WorkerReportSchema.parse(JSON.parse(outcome.finalText));
    expect(report.changedPaths).toEqual(['src/greet.ts', 'src/existing.ts']);
    expect(report.testResults).toEqual([]);
    expect(report.commitSha).toBeNull();
    expect(events.some((e) => e.type === 'artifact')).toBe(true);

    // The model saw the file list and the hinted file's contents.
    const messages = requests[0]?.body?.messages as Array<{ role: string; content: string }>;
    const user = messages.find((m) => m.role === 'user')?.content ?? '';
    expect(user).toContain('src/existing.ts');
    expect(user).toContain('export const existing = 1;');
  });

  it('refuses the whole edit set when any path is disallowed', async () => {
    for (const badPath of [
      '../outside.txt',
      '.env',
      'C:/Windows/evil.txt',
      '.git/config',
      'src/../../x.txt',
      'src/NUL.txt',
      'src/COM1 .log',
      'src/CONOUT
    ]) {
      handler = (_req, res) =>
        json(
          res,
          200,
          chat(
            JSON.stringify({
              files: [
                { path: 'src/fine.ts', content: 'ok' },
                { path: badPath, content: 'nope' },
              ],
            }),
          ),
        );
      const { outcome } = await run(adapter(), false);
      expect(outcome.status, badPath).toBe('failed');
      expect(outcome.errorClass, badPath).toBe('unsafe_action');
      expect(existsSync(join(workDir, 'src', 'fine.ts')), badPath).toBe(false);
    }
  });

  it('explains truncated output that is not valid JSON', async () => {
    handler = (_req, res) =>
      json(res, 200, chat('{"files": [{"path": "a.ts", "content": "unterminated', 'length'));
    const { outcome } = await run(adapter(), false);
    expect(outcome.errorClass).toBe('invalid_output');
    expect(outcome.stderrSummary).toMatch(/output token limit/);
  });

  it('classifies rate limits, unknown models, and rejected keys', async () => {
    handler = (_req, res) => json(res, 429, { error: { message: 'Rate limit reached' } });
    expect((await run(adapter(), true)).outcome.errorClass).toBe('quota_or_rate_limit');

    handler = (_req, res) =>
      json(res, 404, {
        error: { message: 'The model `nope` does not exist', code: 'model_not_found' },
      });
    expect((await run(adapter(), true)).outcome.errorClass).toBe('model_unavailable');

    handler = (_req, res) =>
      json(res, 401, {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      });
    const anthropic = adapter({
      protocol: 'anthropic',
      model: 'claude-test',
      getStoredKey: () => 'rejected-test-key',
    });
    const denied = await run(anthropic, true);
    expect(denied.outcome.errorClass).toBe('auth_required');
    expect(denied.outcome.stderrSummary).not.toContain('rejected-test-key');
  });

  it('reads Anthropic text blocks and sends max_tokens', async () => {
    handler = (_req, res) =>
      json(res, 200, {
        content: [
          { type: 'text', text: 'TRIAD' },
          { type: 'text', text: '_OK' },
        ],
        stop_reason: 'end_turn',
      });
    const a = adapter({
      protocol: 'anthropic',
      model: 'claude-test',
      maxOutputTokens: 4096,
      getStoredKey: () => 'test-api-key',
    });
    const { outcome } = await run(a, true);
    expect(outcome.finalText).toBe('TRIAD_OK');
    expect(requests[0]?.url).toBe('/v1/messages');
    expect(requests[0]?.body?.max_tokens).toBe(4096);
    expect(typeof requests[0]?.body?.system).toBe('string');
  });

  it('cancels an in-flight request and times out a slow one', async () => {
    handler = (_req, res) => setTimeout(() => json(res, 200, chat('late')), 4000);
    const a = adapter();
    const handle = await a.start(
      { runId: 'cancel-me', task: task(), prompt: 'x', readOnly: true },
      () => undefined,
    );
    setTimeout(() => void a.cancel('cancel-me'), 200);
    expect((await handle.done).status).toBe('cancelled');

    const slow = await run(adapter(), true, task({ timeoutSeconds: 1 }));
    expect(slow.outcome.status).toBe('timed_out');
  });
});
,
    ]) {
      handler = (_req, res) =>
        json(
          res,
          200,
          chat(
            JSON.stringify({
              files: [
                { path: 'src/fine.ts', content: 'ok' },
                { path: badPath, content: 'nope' },
              ],
            }),
          ),
        );
      const { outcome } = await run(adapter(), false);
      expect(outcome.status, badPath).toBe('failed');
      expect(outcome.errorClass, badPath).toBe('unsafe_action');
      expect(existsSync(join(workDir, 'src', 'fine.ts')), badPath).toBe(false);
    }
  });

  it('explains truncated output that is not valid JSON', async () => {
    handler = (_req, res) =>
      json(res, 200, chat('{"files": [{"path": "a.ts", "content": "unterminated', 'length'));
    const { outcome } = await run(adapter(), false);
    expect(outcome.errorClass).toBe('invalid_output');
    expect(outcome.stderrSummary).toMatch(/output token limit/);
  });

  it('classifies rate limits, unknown models, and rejected keys', async () => {
    handler = (_req, res) => json(res, 429, { error: { message: 'Rate limit reached' } });
    expect((await run(adapter(), true)).outcome.errorClass).toBe('quota_or_rate_limit');

    handler = (_req, res) =>
      json(res, 404, {
        error: { message: 'The model `nope` does not exist', code: 'model_not_found' },
      });
    expect((await run(adapter(), true)).outcome.errorClass).toBe('model_unavailable');

    handler = (_req, res) =>
      json(res, 401, {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      });
    const anthropic = adapter({
      protocol: 'anthropic',
      model: 'claude-test',
      getStoredKey: () => 'rejected-test-key',
    });
    const denied = await run(anthropic, true);
    expect(denied.outcome.errorClass).toBe('auth_required');
    expect(denied.outcome.stderrSummary).not.toContain('rejected-test-key');
  });

  it('reads Anthropic text blocks and sends max_tokens', async () => {
    handler = (_req, res) =>
      json(res, 200, {
        content: [
          { type: 'text', text: 'TRIAD' },
          { type: 'text', text: '_OK' },
        ],
        stop_reason: 'end_turn',
      });
    const a = adapter({
      protocol: 'anthropic',
      model: 'claude-test',
      maxOutputTokens: 4096,
      getStoredKey: () => 'test-api-key',
    });
    const { outcome } = await run(a, true);
    expect(outcome.finalText).toBe('TRIAD_OK');
    expect(requests[0]?.url).toBe('/v1/messages');
    expect(requests[0]?.body?.max_tokens).toBe(4096);
    expect(typeof requests[0]?.body?.system).toBe('string');
  });

  it('cancels an in-flight request and times out a slow one', async () => {
    handler = (_req, res) => setTimeout(() => json(res, 200, chat('late')), 4000);
    const a = adapter();
    const handle = await a.start(
      { runId: 'cancel-me', task: task(), prompt: 'x', readOnly: true },
      () => undefined,
    );
    setTimeout(() => void a.cancel('cancel-me'), 200);
    expect((await handle.done).status).toBe('cancelled');

    const slow = await run(adapter(), true, task({ timeoutSeconds: 1 }));
    expect(slow.outcome.status).toBe('timed_out');
  });
});
