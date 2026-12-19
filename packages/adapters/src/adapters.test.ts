import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentTask } from '@triad/contracts';
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  GeminiAdapter,
  MockAgentAdapter,
  buildChildEnv,
  classifyProviderFailure,
  cliProfileEnvironment,
  extractNodeEntryFromWindowsCmdShim,
  extractProviderErrorMessage,
  isProcessAlive,
  parseAntigravityLine,
  parseClaudeLine,
  parseCodexLine,
  parseGeminiLine,
} from './index.js';

const BASE_TASK: AgentTask = {
  taskId: 'T1',
  missionId: 'M1',
  planRevision: 1,
  objective: 'Test objective',
  acceptanceCriteria: ['passes'],
  worktreePath: tmpdir(),
  baseSha: 'a'.repeat(40),
  contextPacketHash: 'b'.repeat(64),
  dependencies: [],
  timeoutSeconds: 30,
};

describe('subscription CLI profiles', () => {
  it('passes scoped homes to CLI probes and runs, and sends Antigravity prompts through stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'triad-cli-profiles-'));
    const script = join(dir, 'fixture.mjs');
    const binary = process.platform === 'win32' ? join(dir, 'fixture.cmd') : script;

    try {
      writeFileSync(
        script,
        [
          '#!/usr/bin/env node',
          "import { readFileSync } from 'node:fs';",
          "import { basename } from 'node:path';",
          'const args = process.argv.slice(2);',
          'if (args.includes("--help")) console.log("exec --json --sandbox --input-format --output-format --mode");',
          'else if (args.includes("--version")) console.log(basename(process.env.CODEX_HOME || "fixture"));',
          'else if (!args.includes("models")) {',
          '  const input = readFileSync(0, "utf8");',
          '  if (args.includes("--input-format")) {',
          '    const response = JSON.stringify({ input: JSON.parse(input), args, home: process.env.HOME, tokenStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE });',
          '    console.log(JSON.stringify({ event: "result", result: { response } }));',
          '  } else {',
          '    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: process.env.CODEX_HOME } }));',
          '  }',
          '}',
        ].join('\n'),
        { mode: 0o700 },
      );
      if (process.platform === 'win32') writeFileSync(binary, '@"%dp0%\\fixture.mjs"');

      const homes = [join(dir, 'worker'), join(dir, 'reviewer')];
      const codex = homes.map(
        (home, index) => new CodexAdapter({ id: 'codex-' + index, codexHome: home, binary }),
      );
      expect(
        (await Promise.all(codex.map((adapter) => adapter.probe()))).map(
          ({ cliVersion }) => cliVersion,
        ),
      ).toEqual(['worker', 'reviewer']);
      const run = {
        runId: 'test',
        task: { ...BASE_TASK, worktreePath: dir },
        prompt: 'Überprüfen',
      };
      const codexRuns = await Promise.all(
        codex.map((adapter) => adapter.start(run, () => undefined)),
      );
      expect(
        (await Promise.all(codexRuns.map(({ done }) => done))).map(({ finalText }) => finalText),
      ).toEqual(homes);

      const antigravityHome = join(dir, 'google');
      const agy = new AntigravityAdapter({ binary, antigravityHome });
      expect((await agy.probe()).status).toBe('available');
      const result = await (await agy.start(run, () => undefined)).done;
      expect(result.status).toBe('succeeded');
      expect(JSON.parse(result.finalText)).toMatchObject({
        home: antigravityHome,
        tokenStorage: 'true',
        input: { event: 'user', message: { content: run.prompt } },
        args: [
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--mode',
          'accept-edits',
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('adapter parsers contract fixtures', () => {
  it('parses Codex JSONL fixtures and degrades safely on malformed JSON', () => {
    const start = parseCodexLine('{"type":"thread.started","thread_id":"thr_123"}');
    expect(start.sessionId).toBe('thr_123');
    expect(start.type).toBe('progress');

    const msg = parseCodexLine(
      JSON.stringify({
        type: 'item.completed',
        id: 'evt_2',
        item: { type: 'agent_message', text: `\x1b[32mDone\x1b[0m key=sk-proj-${'X'.repeat(32)}` },
      }),
    );
    expect(msg.type).toBe('output');
    expect(msg.text).toBe('Done key=[REDACTED:OPENAI_KEY]');

    const malformed = parseCodexLine('{broken json line');
    expect(malformed.type).toBe('output');
    expect(malformed.payload.parseFallback).toBe(true);
  });

  it('parses Claude stream-json fixtures including errors and missing session IDs', () => {
    const init = parseClaudeLine('{"type":"system","subtype":"init","session_id":"cl_abc"}');
    expect(init.sessionId).toBe('cl_abc');

    const assistant = parseClaudeLine(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Implemented endpoint"}]}}',
    );
    expect(assistant.type).toBe('output');
    expect(assistant.text).toBe('Implemented endpoint');

    const errResult = parseClaudeLine('{"type":"result","is_error":true,"result":"Auth expired"}');
    expect(errResult.type).toBe('failed');
  });

  it('parses Gemini stream-json fixtures including tool requests and results', () => {
    const init = parseGeminiLine('{"type":"init","session_id":"gem_42"}');
    expect(init.sessionId).toBe('gem_42');

    const tool = parseGeminiLine('{"type":"tool_use","tool_name":"write_file"}');
    expect(tool.type).toBe('tool_request');

    const res = parseGeminiLine('{"type":"result","status":"success","response":"All good"}');
    expect(res.type).toBe('output');
    expect(res.text).toBe('All good');
  });

  it('uses the terminal Antigravity result rather than partial stream output', () => {
    expect(
      parseAntigravityLine(
        JSON.stringify({
          event: 'step_update',
          step_update: { text_delta: 'partial' },
        }),
      ).finalResponse,
    ).toBeUndefined();
    expect(
      parseAntigravityLine(
        JSON.stringify({
          event: 'result',
          result: { response: '{"summary":"done"}', conversation_id: 'agy-1' },
        }),
      ),
    ).toMatchObject({ finalResponse: '{"summary":"done"}', sessionId: 'agy-1' });
    expect(
      parseAntigravityLine(
        JSON.stringify({
          event: 'error',
          error: { message: 'authentication required' },
        }),
      ).terminalError,
    ).toBe('authentication required');
  });

  it('classifies auth, quota, timeout, cancelled, and binary_missing failures', () => {
    expect(
      classifyProviderFailure({
        exitCode: 1,
        stderr: 'Error 401: Unauthorized - please sign in',
        stdout: '',
        timedOut: false,
        cancelled: false,
      }),
    ).toBe('auth_required');

    expect(
      classifyProviderFailure({
        exitCode: 1,
        stderr: 'HTTP 429 Too Many Requests: quota exceeded',
        stdout: '',
        timedOut: false,
        cancelled: false,
      }),
    ).toBe('quota_or_rate_limit');

    expect(
      classifyProviderFailure({
        exitCode: null,
        stderr: '',
        stdout: '',
        timedOut: true,
        cancelled: false,
      }),
    ).toBe('timeout');

    expect(
      classifyProviderFailure({
        exitCode: null,
        stderr: '',
        stdout: '',
        timedOut: false,
        cancelled: true,
      }),
    ).toBe('cancelled');
  });

  it('classifies the Codex model rejection and Gemini client deprecation seen in live runs', () => {
    const codexStdout =
      '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6.2-sol\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}';
    const codexStderr =
      'ERROR codex_rmcp_client::oauth::refresh_transaction: error=OAuth tokens for server cloudflare cannot be refreshed; authorization required';
    expect(
      classifyProviderFailure({
        exitCode: 1,
        stderr: codexStderr,
        stdout: codexStdout,
        timedOut: false,
        cancelled: false,
      }),
    ).toBe('model_unavailable');
    expect(extractProviderErrorMessage(codexStderr, codexStdout)).toBe(
      "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
    );

    const geminiStderr = [
      '    {',
      "      reasonCode: 'UNSUPPORTED_CLIENT',",
      "      reasonMessage: 'This client is no longer supported for Gemini Code Assist for individuals. To continue using Gemini, please migrate to the Antigravity suite of products: https://antigravity.google',",
      '    }',
    ].join('\n');
    expect(
      classifyProviderFailure({
        exitCode: 55,
        stderr: geminiStderr,
        stdout: '',
        timedOut: false,
        cancelled: false,
      }),
    ).toBe('auth_required');
    expect(extractProviderErrorMessage(geminiStderr, '')).toMatch(
      /^This client is no longer supported/,
    );
  });

  it('passes model overrides and keeps prompts off the command line', () => {
    const codex = new CodexAdapter({ model: 'gpt-test' });
    const gemini = new GeminiAdapter({ model: 'gemini-test' });
    const claude = new ClaudeAdapter({ model: 'claude-test' });
    const argsOf = (adapter: object) =>
      (
        adapter as {
          spec: {
            buildStartArgs: (
              r: unknown,
              m: string | null,
            ) => { args: string[]; stdinPayload?: string };
          };
        }
      ).spec;
    const request = { runId: 'r', task: BASE_TASK, prompt: 'x'.repeat(40_000), readOnly: true };
    for (const [adapter, flag, model] of [
      [codex, '-m', 'gpt-test'],
      [gemini, '-m', 'gemini-test'],
      [claude, '--model', 'claude-test'],
    ] as const) {
      const { args, stdinPayload } = argsOf(adapter).buildStartArgs(request, model);
      expect(args[args.indexOf(flag) + 1]).toBe(model);
      expect(stdinPayload).toHaveLength(40_000);
      expect(args.join(' ').length).toBeLessThan(2_000);
    }
    expect(argsOf(codex).buildStartArgs(request, null).args).toContain('--skip-git-repo-check');
  });
});

describe('adapter probe and process-tree supervision', () => {
  it('reports binary_missing cleanly for non-existent binary override', async () => {
    const missing = new ClaudeAdapter({ binary: 'definitely-nonexistent-triad-binary-xyz' });
    const report = await missing.probe();
    expect(report.status).toBe('binary_missing');
    expect(report.supportsHeadless).toBe(false);
  });

  it('probes locally installed Codex and Gemini CLIs truthfully without faking', async () => {
    const codexReport = await new CodexAdapter().probe();
    const geminiReport = await new GeminiAdapter().probe();
    const claudeReport = await new ClaudeAdapter().probe();

    for (const r of [codexReport, geminiReport, claudeReport]) {
      expect(['available', 'binary_missing', 'auth_required', 'unsupported', 'error']).toContain(
        r.status,
      );
    }
  });

  it('cancels a hung child process tree cleanly with zero orphan processes', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'triad-cancel-'));
    try {
      const adapter = new MockAgentAdapter({ mode: 'hang' });
      const events: AgentEvent[] = [];
      const handle = await adapter.start(
        {
          runId: 'run-cancel-1',
          task: { ...BASE_TASK, worktreePath: workDir },
          prompt: 'hang test',
        },
        (e) => events.push(e),
      );

      expect(handle.pid).toBeTruthy();
      await new Promise((r) => setTimeout(r, 150));
      await adapter.cancel('run-cancel-1');
      const outcome = await handle.done;

      expect(outcome.status).toBe('cancelled');
      expect(outcome.errorClass).toBe('cancelled');
      if (handle.pid) {
        expect(isProcessAlive(handle.pid)).toBe(false);
      }
      expect(events.some((e) => e.type === 'cancelled')).toBe(true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('classifies mock auth_error and rate_limit accurately', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'triad-err-'));
    try {
      const authAdapter = new MockAgentAdapter({ mode: 'auth_error', delayMs: 10 });
      const h1 = await authAdapter.start(
        { runId: 'r-auth', task: { ...BASE_TASK, worktreePath: workDir }, prompt: 'p' },
        () => undefined,
      );
      const o1 = await h1.done;
      expect(o1.status).toBe('failed');
      expect(o1.errorClass).toBe('auth_required');

      const rateAdapter = new MockAgentAdapter({ mode: 'rate_limit', delayMs: 10 });
      const h2 = await rateAdapter.start(
        { runId: 'r-rate', task: { ...BASE_TASK, worktreePath: workDir }, prompt: 'p' },
        () => undefined,
      );
      const o2 = await h2.done;
      expect(o2.status).toBe('failed');
      expect(o2.errorClass).toBe('quota_or_rate_limit');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('hardens child env allowlist, shim containment, parser errors, and model flags', () => {
    const origSecret = process.env.TRIAD_UNRELATED_SECRET;
    process.env.TRIAD_UNRELATED_SECRET = 'must-not-leak';
    try {
      const env = buildChildEnv({ OPENAI_API_KEY: undefined });
      expect(env.TRIAD_UNRELATED_SECRET).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
    } finally {
      if (origSecret === undefined) delete process.env.TRIAD_UNRELATED_SECRET;
      else process.env.TRIAD_UNRELATED_SECRET = origSecret;
    }

    const codexIsolated = cliProfileEnvironment('codex', { codexHome: '/tmp/c1' });
    expect('OPENAI_API_KEY' in codexIsolated && codexIsolated.OPENAI_API_KEY === undefined).toBe(
      true,
    );

    const shimDir = mkdtempSync(join(tmpdir(), 'triad-shim-'));
    try {
      const outside = join(shimDir, 'escape.js');
      writeFileSync(outside, 'console.log(1);');
      const sub = join(shimDir, 'bin');
      mkdirSync(sub);
      const shim = join(sub, 'bad.cmd');
      writeFileSync(shim, '"%_prog%" "%dp0%\\..\\escape.js" %*\r\n');
      expect(extractNodeEntryFromWindowsCmdShim(shim)).toBeNull();
    } finally {
      rmSync(shimDir, { recursive: true, force: true });
    }

    expect(
      classifyProviderFailure({
        exitCode: 1,
        stderr: 'line 1401 failed near id 2429',
        stdout: 'rate limit unauthorized invalid api key',
        timedOut: false,
        cancelled: false,
      }),
    ).toBe('internal_error');

    expect(parseCodexLine(JSON.stringify({ type: 'error', message: 'boom' })).terminalError).toBe(
      'boom',
    );
    expect(
      parseClaudeLine(JSON.stringify({ type: 'result', is_error: true, result: 'denied' }))
        .terminalError,
    ).toBe('denied');
    expect(
      parseGeminiLine(JSON.stringify({ type: 'message', role: 'user', content: 'TRIAD_OK' })).text,
    ).toBeUndefined();
    expect(
      parseGeminiLine(JSON.stringify({ type: 'result', status: 'error', error: 'bad' }))
        .terminalError,
    ).toBe('bad');
    expect(
      parseAntigravityLine(JSON.stringify({ event: 'result', result: { response: 'recovered' } }))
        .clearTerminalError,
    ).toBe(true);
    expect(() => new CodexAdapter({ model: '--dangerously-skip-permissions' })).toThrow();
  });
});
