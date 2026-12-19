import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  createStreamingLineSanitizer,
  sanitizeStreamText,
  type AgentEvent,
  type CapabilityReport,
  type CliAdapterKind,
  type ProviderId,
} from '@triad/contracts';
import {
  classifyProviderFailure,
  extractProviderErrorMessage,
  parseClaudeLine,
  parseCodexLine,
  parseGeminiLine,
  parseAntigravityLine,
  type ParsedProviderLine,
} from './parsers.js';
import {
  buildChildEnv,
  resolveExecutable,
  runProbeCommand,
  terminateProcessTree,
  type ActiveChildEntry,
  type ResolvedSpawnTarget,
} from './process-supervisor.js';
import type { AgentAdapter, AgentRunHandle, AgentRunOutcome, AgentRunRequest } from './types.js';

export interface CliAdapterOptions {
  readonly id?: ProviderId;
  readonly label?: string;
  readonly codexHome?: string;
  readonly claudeHome?: string;
  readonly antigravityHome?: string;
  /** Executable name on PATH or an absolute path. */
  readonly binary?: string;
  /** Model passed to the CLI. Omit to use the CLI's configured default. */
  readonly model?: string;
}

const VENDOR_PASSTHROUGH_ENV: Record<CliAdapterKind, readonly string[]> = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'],
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  antigravity: [],
};

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MAX_LINE_BUFFER_CHARS = 256 * 1024;
const MAX_EMITTED_LOG_EVENTS = 2_000;

export function cliProfileEnvironment(
  adapter: CliAdapterKind,
  options: Pick<CliAdapterOptions, 'codexHome' | 'claudeHome' | 'antigravityHome'>,
): NodeJS.ProcessEnv {
  if (adapter === 'antigravity') {
    const home = options.antigravityHome;
    return {
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      AGY_ADC_AUTH: undefined,
      ...(home
        ? {
            HOME: home,
            USERPROFILE: home,
            ...(process.platform !== 'win32'
              ? {
                  XDG_CONFIG_HOME: join(home, '.config'),
                  XDG_DATA_HOME: join(home, '.local', 'share'),
                }
              : {}),
            AGY_ACCOUNT: undefined,
            // The OS credential store is shared by all agy processes for this OS user.
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
            AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          }
        : {}),
    };
  }
  if (adapter === 'codex' && options.codexHome) {
    return {
      CODEX_HOME: options.codexHome,
      OPENAI_API_KEY: undefined,
      CODEX_API_KEY: undefined,
    };
  }
  if (adapter === 'claude' && options.claudeHome) {
    return {
      CLAUDE_CONFIG_DIR: options.claudeHome,
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
    };
  }
  return {};
}

interface CliAdapterSpec {
  readonly id: CliAdapterKind;
  readonly requiresFinalResponse?: boolean;
  readonly defaultBinary: string;
  readonly versionArgs: readonly string[];
  readonly helpArgs: readonly string[];
  /** Optional command that prints the models this CLI offers, and its parser. */
  readonly modelList?: {
    readonly args: readonly string[];
    readonly parse: (stdout: string) => string[];
  };
  readonly parseLine: (line: string) => ParsedProviderLine;
  readonly detectCapabilities: (helpOutput: string) => {
    supportsHeadless: boolean;
    supportsJsonStream: boolean;
    supportsResume: boolean;
    supportsWorkdirFlag: boolean;
    detectedFlags: string[];
  };
  readonly buildStartArgs: (
    request: AgentRunRequest,
    model: string | null,
    sessionId?: string,
  ) => {
    args: string[];
    stdinPayload?: string;
  };
}

abstract class BaseCliAdapter implements AgentAdapter {
  readonly id: ProviderId;
  readonly kind = 'cli' as const;
  protected readonly binary: string;
  protected readonly model: string | null;
  private readonly spec: CliAdapterSpec;
  private readonly label?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly active = new Map<string, ActiveChildEntry>();

  constructor(spec: CliAdapterSpec, options: CliAdapterOptions = {}) {
    this.id = options.id ?? spec.id;
    this.label = options.label;
    this.env = cliProfileEnvironment(spec.id, options);
    this.spec = spec;
    this.binary = options.binary?.trim() || spec.defaultBinary;
    const rawModel = options.model?.trim() || null;
    if (rawModel && rawModel.startsWith('-')) {
      throw new Error(`Invalid CLI model for "${this.id}": must not start with "-".`);
    }
    this.model = rawModel;
  }

  async probe(): Promise<CapabilityReport> {
    const report = await this.probeCli();
    return { kind: 'cli', label: this.label, model: this.model, models: [], ...report };
  }

  private async probeCli(): Promise<
    Omit<CapabilityReport, 'kind' | 'model' | 'models'> & { models?: string[] }
  > {
    const checkedAt = new Date().toISOString();
    const target = this.resolveTarget();
    if (!target) {
      return {
        provider: this.id,
        status: 'binary_missing',
        binaryPath: null,
        cliVersion: null,
        supportsHeadless: false,
        supportsJsonStream: false,
        supportsResume: false,
        supportsWorkdirFlag: false,
        detectedFlags: [],
        message: `Executable "${this.binary}" not found on PATH. Install the official ${this.id} CLI and authenticate it.`,
        checkedAt,
      };
    }

    const verRes = await runProbeCommand(target, this.spec.versionArgs, 8_000);
    const cliVersion =
      sanitizeStreamText((verRes.stdout || verRes.stderr).trim().split(/\r?\n/)[0] ?? '', 120) ||
      null;

    const helpRes = await runProbeCommand(target, this.spec.helpArgs, 10_000);
    const helpCombined = `${helpRes.stdout}\n${helpRes.stderr}`;

    if (helpRes.timedOut) {
      return {
        provider: this.id,
        status: 'error',
        binaryPath: target.displayPath,
        cliVersion,
        supportsHeadless: false,
        supportsJsonStream: false,
        supportsResume: false,
        supportsWorkdirFlag: false,
        detectedFlags: [],
        message: `Probing "${this.binary}" timed out.`,
        checkedAt,
      };
    }

    const caps = this.spec.detectCapabilities(helpCombined);
    if (!caps.supportsHeadless) {
      return {
        provider: this.id,
        status: 'unsupported',
        binaryPath: target.displayPath,
        cliVersion,
        ...caps,
        message: `Detected ${this.id} (${cliVersion ?? 'unknown version'}), but supported headless flags were not found in CLI help.`,
        checkedAt,
      };
    }

    const authArgs =
      this.spec.id === 'codex' && this.env.CODEX_HOME
        ? ['login', 'status']
        : this.spec.id === 'antigravity' && this.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
          ? ['login', '--status']
          : null;
    if (authArgs) {
      const auth = await runProbeCommand(target, authArgs, 8_000);
      if (auth.exitCode !== 0 || auth.timedOut) {
        return {
          provider: this.id,
          status: auth.exitCode === 1 && !auth.timedOut ? 'auth_required' : 'error',
          binaryPath: target.displayPath,
          cliVersion,
          ...caps,
          message: 'Could not verify CLI sign-in. Check the account in Settings.',
          checkedAt,
        };
      }
    }

    const models: string[] = [];
    if (this.spec.modelList) {
      const listRes = await runProbeCommand(target, this.spec.modelList.args, 10_000);
      if (!listRes.timedOut && listRes.exitCode === 0) {
        try {
          models.push(...this.spec.modelList.parse(listRes.stdout).slice(0, 100));
        } catch {
          // The model list is informational; ignore format changes.
        }
      }
    }

    const modelNote = this.model
      ? `Requests model "${this.model}".`
      : 'Uses the model set in the CLI configuration.';
    return {
      provider: this.id,
      status: 'available',
      binaryPath: target.displayPath,
      cliVersion,
      ...caps,
      models,
      message: `Headless mode found. ${modelNote} Sign-in is handled by the CLI; use Test to confirm it can answer.`,
      checkedAt,
    };
  }

  private resolveTarget(): ResolvedSpawnTarget | null {
    const target = resolveExecutable(this.binary);
    return target ? { ...target, env: { ...target.env, ...this.env } } : null;
  }

  async start(
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<AgentRunHandle> {
    return this.launch(request, emit);
  }

  async resume(
    sessionId: string,
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<AgentRunHandle> {
    return this.launch(request, emit, sessionId);
  }

  async cancel(runId: string): Promise<void> {
    const entry = this.active.get(runId);
    if (entry) {
      await entry.cancel();
    }
  }

  private async launch(
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
    sessionId?: string,
  ): Promise<AgentRunHandle> {
    const target = this.resolveTarget();
    if (!target) {
      const failedOutcome: AgentRunOutcome = {
        runId: request.runId,
        status: 'failed',
        exitCode: 127,
        errorClass: 'binary_missing',
        providerSessionId: null,
        finalText: '',
        stderrSummary: `Binary "${this.binary}" not found on PATH`,
        durationMs: 0,
      };
      emit(
        this.makeEvent(request, 0, 'failed', {
          errorClass: 'binary_missing',
          message: failedOutcome.stderrSummary,
        }),
      );
      return { runId: request.runId, pid: null, done: Promise.resolve(failedOutcome) };
    }

    return this.spawnSupervised(target, request, emit, sessionId);
  }

  protected spawnSupervised(
    target: ResolvedSpawnTarget,
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
    sessionId?: string,
  ): AgentRunHandle {
    if (sessionId !== undefined && !SAFE_SESSION_ID.test(sessionId)) {
      throw new Error('Invalid provider session identifier.');
    }
    const previous = this.active.get(request.runId);
    if (previous) {
      void previous.cancel().catch(() => undefined);
    }

    const startedAt = Date.now();
    const { args, stdinPayload } = this.spec.buildStartArgs(request, this.model, sessionId);
    const maxLogBytes = request.maxLogBytes ?? 5_000_000;
    const timeoutMs = request.task.timeoutSeconds * 1000;

    let seq = 0;
    let totalBytes = 0;
    let emittedLogEvents = 0;
    let logTruncatedNotified = false;
    let cancelled = false;
    let timedOut = false;
    let observedSessionId: string | null = sessionId ?? null;
    const outputTexts: string[] = [];
    let terminalResponse: string | undefined;
    let terminalError: string | undefined;
    const headStderrLines: string[] = [];
    const tailStderrLines: string[] = [];
    const sanitizeStderrLine = createStreamingLineSanitizer(4096);
    const sanitizeStdoutLine = createStreamingLineSanitizer(8192);

    const recordStderrLine = (line: string) => {
      if (headStderrLines.length < 20) {
        headStderrLines.push(line);
      } else {
        tailStderrLines.push(line);
        if (tailStderrLines.length > 80) tailStderrLines.shift();
      }
    };
    const allStderrLines = () => [...headStderrLines, ...tailStderrLines];

    const childEnv = buildChildEnv(
      {
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        ...(request.envOverrides ?? {}),
        ...target.env,
      },
      VENDOR_PASSTHROUGH_ENV[this.spec.id],
    );

    const child = spawn(target.command, [...target.prefixArgs, ...args], {
      cwd: request.task.worktreePath,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const emitNext = (
      type: AgentEvent['type'],
      payload: Record<string, unknown>,
      providerEventId: string | null = null,
    ) => {
      emit(this.makeEvent(request, seq++, type, payload, providerEventId));
    };

    const emitLogEvent = (
      type: AgentEvent['type'],
      payload: Record<string, unknown>,
      providerEventId: string | null = null,
    ) => {
      if (totalBytes > maxLogBytes || emittedLogEvents >= MAX_EMITTED_LOG_EVENTS) {
        if (!logTruncatedNotified) {
          logTruncatedNotified = true;
          emitNext('progress', {
            warning: 'Output log budget reached; additional log events suppressed.',
          });
        }
        return;
      }
      emittedLogEvents += 1;
      emitNext(type, payload, providerEventId);
    };

    const cancelRun = async (): Promise<void> => {
      if (cancelled) return;
      cancelled = true;
      await terminateProcessTree(child);
    };

    this.active.set(request.runId, { child, cancel: cancelRun });

    try {
      emitNext('started', {
        provider: this.id,
        pid: child.pid ?? null,
        resumed: Boolean(sessionId),
        worktreePath: request.task.worktreePath,
      });
    } catch (err) {
      this.active.delete(request.runId);
      void terminateProcessTree(child).catch(() => undefined);
      throw err;
    }

    // An authentication or startup failure can close the pipe before the prompt is written.
    child.stdin?.on('error', () => undefined);
    if (stdinPayload !== undefined && child.stdin) {
      child.stdin.write(stdinPayload, 'utf8');
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child);
    }, timeoutMs);

    const heartbeatTimer = setInterval(() => {
      emitNext('heartbeat', { pid: child.pid ?? null, elapsedMs: Date.now() - startedAt });
    }, 15_000);
    heartbeatTimer.unref?.();

    let stdoutBuffer = '';
    const processStdoutLine = (line: string) => {
      if (!line.trim()) return;
      const parsed = this.spec.parseLine(line);
      if (parsed.sessionId) {
        observedSessionId = parsed.sessionId;
      }
      if (parsed.clearTerminalError) terminalError = undefined;
      if (parsed.finalResponse) terminalResponse = parsed.finalResponse;
      if (parsed.terminalError) terminalError = parsed.terminalError;
      if (parsed.text) {
        const cleanText = sanitizeStdoutLine(parsed.text);
        outputTexts.push(cleanText);
        if (outputTexts.length > 200) {
          outputTexts.shift();
        }
      }
      emitLogEvent(parsed.type, parsed.payload, parsed.providerEventId ?? null);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      totalBytes += Buffer.byteLength(chunk);
      // Keep scanning bounded stdout lines even after hitting maxLogBytes so terminal results/errors aren't lost.
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        processStdoutLine(line);
        idx = stdoutBuffer.indexOf('\n');
      }
      if (stdoutBuffer.length > MAX_LINE_BUFFER_CHARS) {
        stdoutBuffer = stdoutBuffer.slice(-MAX_LINE_BUFFER_CHARS);
      }
    });

    let stderrBuffer = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      totalBytes += Buffer.byteLength(chunk);
      stderrBuffer += chunk;
      let idx = stderrBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = sanitizeStderrLine(stderrBuffer.slice(0, idx).replace(/\r$/, ''));
        stderrBuffer = stderrBuffer.slice(idx + 1);
        if (line.trim()) {
          recordStderrLine(line);
          emitLogEvent('output', { stream: 'stderr', text: line });
        }
        idx = stderrBuffer.indexOf('\n');
      }
      if (stderrBuffer.length > MAX_LINE_BUFFER_CHARS) {
        stderrBuffer = stderrBuffer.slice(-MAX_LINE_BUFFER_CHARS);
      }
    });

    const done = new Promise<AgentRunOutcome>((resolveDone) => {
      let finished = false;
      const finish = (exitCode: number | null, spawnErr?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeoutTimer);
        clearInterval(heartbeatTimer);
        this.active.delete(request.runId);

        if (stdoutBuffer.trim()) {
          processStdoutLine(stdoutBuffer);
        }
        if (stderrBuffer.trim()) {
          const clean = sanitizeStderrLine(stderrBuffer.trim());
          recordStderrLine(clean);
          emitLogEvent('output', { stream: 'stderr', text: clean });
        }
        if (spawnErr) {
          recordStderrLine(sanitizeStreamText(spawnErr.message, 1024));
        }

        const durationMs = Date.now() - startedAt;
        if (terminalError) recordStderrLine(terminalError);
        if (
          this.spec.requiresFinalResponse &&
          !terminalResponse &&
          !terminalError &&
          exitCode === 0
        ) {
          recordStderrLine('The CLI exited without a final result.');
        }
        const finalText = terminalResponse ?? outputTexts.join('\n').trim();
        const combinedStderr = allStderrLines();
        const stderrSummary = combinedStderr.slice(-10).join('\n');

        if (cancelled) {
          emitNext('cancelled', { exitCode, durationMs });
          resolveDone({
            runId: request.runId,
            status: 'cancelled',
            exitCode,
            errorClass: 'cancelled',
            providerSessionId: observedSessionId,
            finalText,
            stderrSummary,
            durationMs,
          });
          return;
        }

        if (timedOut) {
          emitNext('failed', { errorClass: 'timeout', exitCode, durationMs });
          resolveDone({
            runId: request.runId,
            status: 'timed_out',
            exitCode,
            errorClass: 'timeout',
            providerSessionId: observedSessionId,
            finalText,
            stderrSummary,
            durationMs,
          });
          return;
        }

        if (
          exitCode === 0 &&
          !spawnErr &&
          !terminalError &&
          (!this.spec.requiresFinalResponse || terminalResponse)
        ) {
          emitNext('completed', {
            exitCode: 0,
            durationMs,
            providerSessionId: observedSessionId,
          });
          resolveDone({
            runId: request.runId,
            status: 'succeeded',
            exitCode: 0,
            errorClass: null,
            providerSessionId: observedSessionId,
            finalText,
            stderrSummary,
            durationMs,
          });
          return;
        }

        const allStderr = combinedStderr.join('\n');
        const errorClass = classifyProviderFailure({
          exitCode,
          stderr: allStderr,
          stdout: finalText,
          timedOut: false,
          cancelled: false,
        });
        const message = extractProviderErrorMessage(allStderr, finalText);
        const summary = message ? `${message}\n${stderrSummary}`.trim() : stderrSummary;
        emitNext('failed', { errorClass, exitCode, message, stderrSummary: summary, durationMs });
        resolveDone({
          runId: request.runId,
          status: 'failed',
          exitCode,
          errorClass,
          providerSessionId: observedSessionId,
          finalText,
          stderrSummary: summary,
          durationMs,
        });
      };

      child.on('error', (err) => finish(127, err));
      child.on('close', (code) => finish(code));
    });

    return {
      runId: request.runId,
      pid: child.pid ?? null,
      done,
    };
  }

  private makeEvent(
    request: AgentRunRequest,
    sequence: number,
    type: AgentEvent['type'],
    payload: Record<string, unknown>,
    providerEventId: string | null = null,
  ): AgentEvent {
    return {
      eventId: randomUUID(),
      missionId: request.task.missionId,
      taskId: request.task.taskId,
      runId: request.runId,
      sequence,
      type,
      timestamp: new Date().toISOString(),
      payload,
      providerEventId,
    };
  }
}

function parseCodexModelCatalog(stdout: string): string[] {
  const parsed = JSON.parse(stdout) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { models?: unknown }).models)
      ? (parsed as { models: unknown[] }).models
      : [];
  const ids: string[] = [];
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue;
    const model = entry as { slug?: unknown; id?: unknown; visibility?: unknown };
    if (model.visibility === 'hide') continue;
    const id = typeof model.slug === 'string' ? model.slug : model.id;
    if (typeof id === 'string' && id.trim()) ids.push(id.trim());
  }
  return ids;
}

export class CodexAdapter extends BaseCliAdapter {
  constructor(options: CliAdapterOptions = {}) {
    super(
      {
        id: 'codex',
        defaultBinary: 'codex',
        versionArgs: ['--version'],
        helpArgs: ['exec', '--help'],
        modelList: { args: ['debug', 'models'], parse: parseCodexModelCatalog },
        parseLine: parseCodexLine,
        detectCapabilities: (help) => {
          const flags: string[] = [];
          if (/--json\b/.test(help)) flags.push('--json');
          if (/--cd\b|-C\b/.test(help)) flags.push('--cd');
          if (/--sandbox\b|-s\b/.test(help)) flags.push('--sandbox');
          if (/\bresume\b/.test(help)) flags.push('resume');
          if (/--color\b/.test(help)) flags.push('--color');
          if (/--skip-git-repo-check\b/.test(help)) flags.push('--skip-git-repo-check');
          return {
            supportsHeadless: /\bexec\b/i.test(help),
            supportsJsonStream: flags.includes('--json'),
            supportsResume: flags.includes('resume'),
            supportsWorkdirFlag: flags.includes('--cd'),
            detectedFlags: flags,
          };
        },
        buildStartArgs: (request, model, sessionId) => {
          const authArgs = options.codexHome ? ['-c', 'forced_login_method="chatgpt"'] : [];
          const modelArgs = model ? ['-m', model] : [];
          if (sessionId) {
            return {
              args: [
                ...authArgs,
                'exec',
                '--color',
                'never',
                '--skip-git-repo-check',
                '-C',
                request.task.worktreePath,
                '-s',
                request.readOnly ? 'read-only' : 'workspace-write',
                'resume',
                '--json',
                ...modelArgs,
                sessionId,
                '-',
              ],
              stdinPayload: request.prompt,
            };
          }
          return {
            args: [
              ...authArgs,
              'exec',
              '--json',
              '--color',
              'never',
              '--skip-git-repo-check',
              ...modelArgs,
              '-C',
              request.task.worktreePath,
              '-s',
              request.readOnly ? 'read-only' : 'workspace-write',
              '-',
            ],
            stdinPayload: request.prompt,
          };
        },
      },
      options,
    );
  }
}

export class ClaudeAdapter extends BaseCliAdapter {
  constructor(options: CliAdapterOptions = {}) {
    super(
      {
        id: 'claude',
        defaultBinary: 'claude',
        versionArgs: ['--version'],
        helpArgs: ['--help'],
        parseLine: parseClaudeLine,
        detectCapabilities: (help) => {
          const flags: string[] = [];
          if (/--print\b|-p\b/.test(help)) flags.push('--print');
          if (/--output-format\b/.test(help)) flags.push('--output-format');
          if (/--resume\b|-r\b/.test(help)) flags.push('--resume');
          if (/--permission-mode\b/.test(help)) flags.push('--permission-mode');
          if (/--model\b/.test(help)) flags.push('--model');
          return {
            supportsHeadless: flags.includes('--print'),
            supportsJsonStream: flags.includes('--output-format'),
            supportsResume: flags.includes('--resume'),
            supportsWorkdirFlag: false,
            detectedFlags: flags,
          };
        },
        buildStartArgs: (request, model, sessionId) => {
          // `plan` keeps read-only runs from editing; `acceptEdits` lets write tasks change files.
          const args = [
            '-p',
            '--output-format',
            'stream-json',
            '--verbose',
            '--permission-mode',
            request.readOnly ? 'plan' : 'acceptEdits',
          ];
          if (model) args.push('--model', model);
          if (sessionId) args.push('--resume', sessionId);
          return { args, stdinPayload: request.prompt };
        },
      },
      options,
    );
  }
}

export class GeminiAdapter extends BaseCliAdapter {
  constructor(options: CliAdapterOptions = {}) {
    super(
      {
        id: 'gemini',
        defaultBinary: 'gemini',
        versionArgs: ['--version'],
        helpArgs: ['--help'],
        parseLine: parseGeminiLine,
        detectCapabilities: (help) => {
          const flags: string[] = [];
          if (/--prompt\b|-p\b/.test(help)) flags.push('--prompt');
          if (/--output-format\b|-o\b/.test(help)) flags.push('--output-format');
          if (/stream-json/.test(help)) flags.push('stream-json');
          if (/--approval-mode\b/.test(help)) flags.push('--approval-mode');
          if (/--resume\b|-r\b/.test(help)) flags.push('--resume');
          if (/--model\b|-m\b/.test(help)) flags.push('--model');
          return {
            supportsHeadless: flags.includes('--prompt'),
            supportsJsonStream: flags.includes('stream-json'),
            supportsResume: flags.includes('--resume'),
            supportsWorkdirFlag: false,
            detectedFlags: flags,
          };
        },
        buildStartArgs: (request, model, sessionId) => {
          // The CLI appends -p to stdin input. Sending the prompt on stdin avoids the
          // ~32k character command-line limit on Windows.
          const args = [
            '-p',
            'Follow the instructions above.',
            '-o',
            'stream-json',
            '--approval-mode',
            request.readOnly ? 'plan' : 'auto_edit',
          ];
          if (model) args.push('-m', model);
          if (sessionId) args.push('-r', sessionId);
          return { args, stdinPayload: request.prompt };
        },
      },
      options,
    );
  }
}

export class AntigravityAdapter extends BaseCliAdapter {
  constructor(options: CliAdapterOptions = {}) {
    super(
      {
        id: 'antigravity',
        defaultBinary: 'agy',
        versionArgs: ['--version'],
        helpArgs: ['--help'],
        modelList: { args: ['models'], parse: parseAntigravityModels },
        parseLine: parseAntigravityLine,
        requiresFinalResponse: true,
        detectCapabilities: (help) => {
          const detectedFlags = [
            '--input-format',
            '--output-format',
            '--mode',
            '--model',
            '--conversation',
          ].filter((flag) => help.includes(flag));
          const supportsHeadless = ['--input-format', '--output-format', '--mode'].every((flag) =>
            detectedFlags.includes(flag),
          );
          return {
            supportsHeadless,
            supportsJsonStream: supportsHeadless,
            supportsResume: detectedFlags.includes('--conversation'),
            supportsWorkdirFlag: false,
            detectedFlags,
          };
        },
        buildStartArgs: (request, model, sessionId) => {
          const args = [
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--mode',
            request.readOnly ? 'plan' : 'accept-edits',
          ];
          if (model) args.push('--model', model);
          if (sessionId) args.push('--conversation', sessionId);
          const stdinPayload =
            JSON.stringify({ event: 'user', message: { content: request.prompt } }) + '\n';
          return { args, stdinPayload };
        },
      },
      options,
    );
  }
}

function parseAntigravityModels(stdout: string): string[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*([a-z][a-z0-9.-]+-[a-z0-9.-]+)\s{2,}\S/i.exec(line);
    return match?.[1] ? [match[1]] : [];
  });
}

const CLI_ADAPTERS = {
  codex: CodexAdapter,
  claude: ClaudeAdapter,
  gemini: GeminiAdapter,
  antigravity: AntigravityAdapter,
} as const;

export function createCliAdapter(
  id: CliAdapterKind,
  options: CliAdapterOptions = {},
): AgentAdapter {
  return new CLI_ADAPTERS[id](options);
}
