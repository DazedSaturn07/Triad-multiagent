import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  sanitizeStreamText,
  type AgentEvent,
  type CapabilityReport,
  type FailureClass,
} from '@triad/contracts';
import {
  nodeRuntimeEnv,
  terminateProcessTree,
  type ActiveChildEntry,
} from './process-supervisor.js';
import type { AgentAdapter, AgentRunHandle, AgentRunOutcome, AgentRunRequest } from './types.js';

type MockMode =
  'commit' | 'no_commit' | 'write_no_commit' | 'fail' | 'hang' | 'auth_error' | 'rate_limit';

export interface MockWorkerOptions {
  /** Provider id reported by this adapter. Defaults to `mock`. */
  readonly id?: string;
  /** Path to a Node.js script to spawn for each mock task run. If omitted, runs built-in deterministic worker. */
  readonly workerScriptPath?: string;
  /** Default delay in ms before completing. */
  readonly delayMs?: number;
  /**
   * Built-in worker behavior. `write_no_commit` edits a file but leaves committing to Triad,
   * like sandboxed CLIs and API models.
   */
  readonly mode?: MockMode;
  /** Per-task mode overrides keyed by taskId. */
  readonly modeByTask?: Record<string, MockMode>;
}

const BUILTIN_MOCK_WORKER_JS = `
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const mode = process.env.TRIAD_MOCK_MODE || 'commit';
const taskId = process.env.TRIAD_MOCK_TASK_ID || 'T1';
const delayMs = Number(process.env.TRIAD_MOCK_DELAY_MS || '40');
const cwd = process.cwd();

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({ type: 'progress', session_id: 'mock-session-' + taskId, message: 'Mock worker started for ' + taskId });

if (mode === 'hang') {
  emit({ type: 'output', text: 'Simulating long-running hung process...' });
  setInterval(() => {}, 10000);
} else {
  setTimeout(() => {
    if (mode === 'auth_error') {
      process.stderr.write('Error 401: Unauthorized - login required\\n');
      process.exit(1);
    }
    if (mode === 'rate_limit') {
      process.stderr.write('Error 429: Rate limit exceeded\\n');
      process.exit(1);
    }
    if (mode === 'fail') {
      process.stderr.write('Simulated worker failure for ' + taskId + '\\n');
      process.exit(2);
    }
    if (mode === 'no_commit') {
      emit({ type: 'output', text: 'Claiming done without creating any git commit.' });
      process.exit(0);
    }

    // Default: commit a deterministic isolated file in the task worktree
    const targetFile = process.env.TRIAD_MOCK_FILE || ('triad-' + taskId.toLowerCase() + '.ts');
    const content = process.env.TRIAD_MOCK_CONTENT || ('export const task_' + taskId.replace(/[^a-zA-Z0-9]/g, '_') + ' = "' + taskId + '";\\n');
    writeFileSync(join(cwd, targetFile), content, 'utf8');
    if (mode === 'write_no_commit') {
      emit({ type: 'output', text: JSON.stringify({ changedPaths: [targetFile], commitSha: null, testResults: [], blockers: [], unresolvedRisks: [] }) });
      process.exit(0);
    }
    execFileSync('git', ['add', targetFile], { cwd });
    execFileSync('git', ['commit', '-m', 'feat(' + taskId + '): implement task via mock worker'], { cwd });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd }).toString('utf8').trim();
    emit({
      type: 'output',
      text: JSON.stringify({
        changedPaths: [targetFile],
        commitSha: sha,
        testResults: [{ command: 'mock-test', exitCode: 0, durationMs: 5, summary: 'passed' }],
        blockers: [],
        unresolvedRisks: [],
        proposedContext: [
          {
            kind: 'note',
            title: 'Implementation note for ' + taskId,
            body: 'Created ' + targetFile + ' at ' + sha
          }
        ]
      })
    });
    process.exit(0);
  }, delayMs);
}
`;

export class MockAgentAdapter implements AgentAdapter {
  readonly id: string;
  readonly kind = 'mock' as const;
  private readonly options: MockWorkerOptions;
  private readonly active = new Map<string, ActiveChildEntry>();

  constructor(options: MockWorkerOptions = {}) {
    this.options = options;
    this.id = options.id ?? 'mock';
  }

  async probe(): Promise<CapabilityReport> {
    return {
      provider: this.id,
      kind: 'mock',
      label: 'Offline mock worker',
      model: null,
      models: [],
      status: 'available',
      binaryPath: process.execPath,
      cliVersion: `node-${process.version}`,
      supportsHeadless: true,
      supportsJsonStream: true,
      supportsResume: true,
      supportsWorkdirFlag: true,
      detectedFlags: ['--mock'],
      message: 'Deterministic local mock adapter ready (spawns supervised Node child processes).',
      checkedAt: new Date().toISOString(),
    };
  }

  async start(
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<AgentRunHandle> {
    return this.runMock(request, emit);
  }

  async resume(
    sessionId: string,
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<AgentRunHandle> {
    return this.runMock(request, emit, sessionId);
  }

  async cancel(runId: string): Promise<void> {
    const entry = this.active.get(runId);
    if (entry) {
      await entry.cancel();
    }
  }

  private runMock(
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
    resumedSessionId?: string,
  ): AgentRunHandle {
    const startedAt = Date.now();
    const mode = this.options.modeByTask?.[request.task.taskId] ?? this.options.mode ?? 'commit';
    const spawnArgs = this.options.workerScriptPath
      ? [this.options.workerScriptPath]
      : ['-e', BUILTIN_MOCK_WORKER_JS];

    const child = spawn(process.execPath, spawnArgs, {
      cwd: request.task.worktreePath,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        TRIAD_MOCK_MODE: mode,
        TRIAD_MOCK_TASK_ID: request.task.taskId,
        TRIAD_MOCK_DELAY_MS: String(this.options.delayMs ?? 40),
        ...(request.envOverrides ?? {}),
        ...nodeRuntimeEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let seq = 0;
    let cancelled = false;
    let timedOut = false;
    let sessionId: string | null = resumedSessionId ?? null;
    const outputs: string[] = [];
    const stderrs: string[] = [];

    const emitNext = (type: AgentEvent['type'], payload: Record<string, unknown>) => {
      emit({
        eventId: randomUUID(),
        missionId: request.task.missionId,
        taskId: request.task.taskId,
        runId: request.runId,
        sequence: seq++,
        type,
        timestamp: new Date().toISOString(),
        payload,
        providerEventId: null,
      });
    };

    emitNext('started', { provider: this.id, pid: child.pid ?? null, mode });

    const cancelRun = async (): Promise<void> => {
      if (cancelled) return;
      cancelled = true;
      await terminateProcessTree(child);
    };
    this.active.set(request.runId, { child, cancel: cancelRun });

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child);
    }, request.task.timeoutSeconds * 1000);

    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) {
          idx = buf.indexOf('\n');
          continue;
        }
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.session_id === 'string') {
            sessionId = parsed.session_id;
          }
          if (parsed.type === 'output' && typeof parsed.text === 'string') {
            const clean = sanitizeStreamText(parsed.text);
            outputs.push(clean);
            emitNext('output', { text: clean });
          } else {
            emitNext('progress', parsed);
          }
        } catch {
          const clean = sanitizeStreamText(line);
          outputs.push(clean);
          emitNext('output', { text: clean });
        }
        idx = buf.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const clean = sanitizeStreamText(chunk.toString('utf8'));
      if (clean.trim()) {
        stderrs.push(clean.trim());
        emitNext('output', { stream: 'stderr', text: clean.trim() });
      }
    });

    const done = new Promise<AgentRunOutcome>((resolveDone) => {
      child.on('error', (error) => {
        stderrs.push(sanitizeStreamText(error.message));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.active.delete(request.runId);
        const durationMs = Date.now() - startedAt;
        const stderrSummary = stderrs.join('\n');
        const finalText = outputs.join('\n');

        if (cancelled) {
          emitNext('cancelled', { exitCode: code, durationMs });
          resolveDone({
            runId: request.runId,
            status: 'cancelled',
            exitCode: code,
            errorClass: 'cancelled',
            providerSessionId: sessionId,
            finalText,
            stderrSummary,
            durationMs,
          });
          return;
        }
        if (timedOut) {
          emitNext('failed', { errorClass: 'timeout', exitCode: code, durationMs });
          resolveDone({
            runId: request.runId,
            status: 'timed_out',
            exitCode: code,
            errorClass: 'timeout',
            providerSessionId: sessionId,
            finalText,
            stderrSummary,
            durationMs,
          });
          return;
        }
        if (code === 0) {
          emitNext('completed', { exitCode: 0, durationMs, providerSessionId: sessionId });
          resolveDone({
            runId: request.runId,
            status: 'succeeded',
            exitCode: 0,
            errorClass: null,
            providerSessionId: sessionId,
            finalText,
            stderrSummary,
            durationMs,
          });
          return;
        }

        let errorClass: FailureClass = 'internal_error';
        if (/401|unauthorized|login required/i.test(stderrSummary)) errorClass = 'auth_required';
        else if (/429|rate limit/i.test(stderrSummary)) errorClass = 'quota_or_rate_limit';

        emitNext('failed', { errorClass, exitCode: code, stderrSummary, durationMs });
        resolveDone({
          runId: request.runId,
          status: 'failed',
          exitCode: code,
          errorClass,
          providerSessionId: sessionId,
          finalText,
          stderrSummary,
          durationMs,
        });
      });
    });

    return { runId: request.runId, pid: child.pid ?? null, done };
  }
}
