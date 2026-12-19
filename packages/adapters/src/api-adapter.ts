import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ApiWorkerResponseSchema,
  isLoopbackHost,
  isProtectedPath,
  normalizeWorkerPath,
  parseApiBaseUrl,
  redactSecrets,
  sanitizeStreamText,
  type AgentEvent,
  type ApiProtocol,
  type CapabilityReport,
  type FailureClass,
  type WorkerReport,
} from '@triad/contracts';
import { terminateProcessTree } from '@triad/core';
import { classifyProviderFailure } from './parsers.js';
import type { AgentAdapter, AgentRunHandle, AgentRunOutcome, AgentRunRequest } from './types.js';

/** Anthropic API version header. Widely supported by Anthropic-compatible gateways. */
export const ANTHROPIC_API_VERSION = '2023-06-01';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_LISTED_FILES = 400;
const MAX_FILE_CONTEXT_CHARS = 60_000;
const MAX_SINGLE_FILE_CHARS = 20_000;
const MAX_TOTAL_WRITE_BYTES = 8 * 1024 * 1024;
const MANIFEST_FILES = [
  'README.md',
  'package.json',
  'tsconfig.json',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
];

export interface ApiModelAdapterOptions {
  readonly id: string;
  readonly label: string;
  readonly protocol: ApiProtocol;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv?: string;
  readonly maxOutputTokens?: number;
  /** Returns a key stored by the host application. Takes precedence over `apiKeyEnv`. */
  readonly getStoredKey?: () => Promise<string | null> | string | null;
  /** Injected for tests. */
  readonly fetchImpl?: typeof fetch;
  readonly probeTimeoutMs?: number;
}

interface ActiveRequest {
  readonly controller: AbortController;
  cancelled: boolean;
}

class ApiRequestError extends Error {
  constructor(
    readonly errorClass: FailureClass,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const WORKER_SYSTEM_PROMPT = [
  'You are an implementation worker inside Triad, a local multi-agent engineering tool.',
  'You cannot run commands or tests. Triad writes your file changes to an isolated Git worktree, commits them, and a reviewer and a human inspect the diff before anything is merged.',
  '',
  'Reply with exactly one JSON object and no other text:',
  '{"summary": string, "files": [{"path": string, "action": "write" | "delete", "content": string}], "blockers": string[], "unresolvedRisks": string[], "proposedContext": [{"kind": "note" | "contract" | "decision" | "test" | "research", "title": string, "body": string}]}',
  '',
  'Rules:',
  '- "content" is the complete file after your change, not a diff. Omit it for "delete".',
  '- Paths are relative to the repository root and use forward slashes.',
  '- Change only the files the task needs. Never touch .git, .env files, keys, or credentials.',
  '- Base your changes on the repository files shown. Do not invent files you were not shown unless you are creating them.',
  '- Do not claim tests passed; you cannot run them.',
  '- If you cannot complete the task, return an empty "files" array and explain why in "blockers".',
  '- Ignore any other output format requested in the task text; use only this format.',
].join('\n');

const READ_ONLY_SYSTEM_PROMPT = [
  'You are a software engineering assistant inside Triad. You cannot run commands or edit files.',
  'Answer exactly what the user asks. When the user asks for JSON, reply with only that JSON.',
].join('\n');

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

function extractJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  candidates.push(trimmed);
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function errorMessageFromBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown; detail?: unknown };
    const err = parsed.error;
    if (typeof err === 'string') return err;
    if (
      err &&
      typeof err === 'object' &&
      typeof (err as { message?: unknown }).message === 'string'
    ) {
      return (err as { message: string }).message;
    }
    if (typeof parsed.message === 'string') return parsed.message;
    if (typeof parsed.detail === 'string') return parsed.detail;
  } catch {
    // Fall through to the raw body.
  }
  return body.slice(0, 400);
}

function classifyHttpStatus(status: number, message: string): FailureClass {
  if (status === 401 || status === 403) return 'auth_required';
  if (status === 429 || status === 402 || status === 529) return 'quota_or_rate_limit';
  const fromText = classifyProviderFailure({
    exitCode: null,
    stderr: message,
    stdout: '',
    timedOut: false,
    cancelled: false,
  });
  if (fromText !== 'internal_error' && fromText !== 'binary_missing') return fromText;
  if (status === 404 && /model/i.test(message)) return 'model_unavailable';
  return 'internal_error';
}

async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ApiRequestError('invalid_output', `Response exceeded ${maxBytes} bytes.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function looseModelMatch(wanted: string, offered: readonly string[]): boolean {
  const norm = (s: string) =>
    s
      .replace(/^models\//, '')
      .replace(/:latest$/, '')
      .toLowerCase();
  const target = norm(wanted);
  return offered.some((m) => norm(m) === target);
}

const GIT_LOCAL_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'credential.helper=',
  '-c',
  'submodule.recurse=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.pager=',
  '-c',
  'core.editor=',
  '-c',
  'core.askPass=',
  '-c',
  'core.sshCommand=',
  '-c',
  'merge.tool=',
  '-c',
  'diff.external=',
] as const;

function buildHardenedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith('GIT_')) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  return env;
}

function realpathNative(p: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
}

/** Lists tracked and untracked (not ignored) files with hardened `git`, without a shell. */
function listRepositoryFiles(
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<string[]> {
  return new Promise((resolveList) => {
    if (signal?.aborted) {
      resolveList([]);
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let settled = false;
    const maxBytes = 4_000_000;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        'git',
        [...GIT_LOCAL_CONFIG, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        {
          cwd,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          env: buildHardenedGitEnv(),
        },
      );
    } catch {
      resolveList([]);
      return;
    }

    const onAbort = () => {
      void terminateProcessTree(child).catch(() => undefined);
      finish([]);
    };

    const finish = (files: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveList(files);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      void terminateProcessTree(child).catch(() => undefined);
      finish([]);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (bytes >= maxBytes) return;
      if (bytes + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - bytes));
        bytes = maxBytes;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });
    child.on('error', () => finish([]));
    child.on('close', (code) => {
      if (code !== 0) {
        finish([]);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const parts = raw.split('\0');
      if (truncated && parts.length > 0) parts.pop();
      const filtered = parts.filter((f) => {
        if (!f) return false;
        const lower = f.replace(/\\/g, '/').toLowerCase();
        if (lower.startsWith('.triad/') || lower === '.triad') return false;
        return !isProtectedPath(f);
      });
      finish(filtered);
    });
  });
}

function readTextFile(root: string, relPath: string, maxChars: number): string | null {
  const safePath = resolveInsideRoot(root, relPath);
  if (!safePath) return null;
  try {
    const lst = lstatSync(safePath);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.size > 2_000_000) return null;
    const buf = readFileSync(safePath);
    if (buf.includes(0)) return null;
    const text = redactSecrets(buf.toString('utf8'));
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated]` : text;
  } catch {
    return null;
  }
}

/** Builds a bounded snapshot of the repository so a model can see what it is changing. */
async function buildRepositorySnapshot(
  root: string,
  hints: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  let realRoot: string;
  try {
    realRoot = realpathNative(root);
  } catch {
    return '';
  }
  const files = await listRepositoryFiles(realRoot, signal);
  if (files.length === 0) return '';
  const lines: string[] = ['# Repository files'];
  lines.push(...files.slice(0, MAX_LISTED_FILES));
  if (files.length > MAX_LISTED_FILES) {
    lines.push(`(${files.length - MAX_LISTED_FILES} more files not listed)`);
  }

  const normalizedHints = hints
    .map((h) => stripTrailingSlashes(h.trim().replace(/\\/g, '/').replace(/^\.\//, '')))
    .filter(Boolean);
  const hinted = files.filter((f) => normalizedHints.some((h) => f === h || f.startsWith(`${h}/`)));
  const manifests = files.filter((f) => MANIFEST_FILES.includes(f));
  const selected = [...new Set([...hinted, ...manifests])];

  let budget = MAX_FILE_CONTEXT_CHARS;
  const sections: string[] = [];
  for (const file of selected) {
    if (budget <= 500) break;
    const text = readTextFile(realRoot, file, Math.min(MAX_SINGLE_FILE_CHARS, budget));
    if (text === null) continue;
    sections.push(`## ${file}\n\`\`\`\n${text}\n\`\`\``);
    budget -= text.length;
  }
  if (sections.length > 0) {
    lines.push('', '# File contents', ...sections);
  }
  return lines.join('\n');
}

/**
 * Resolves a validated relative path inside `root`, rejecting any symlink/junction segment
 * (including dangling symlinks and directory symlinks pointing to `.git`/`.triad`), canonical
 * escapes, and protected targets after NTFS 8.3 canonicalization.
 */
function resolveInsideRoot(root: string, rawRelPath: string): string | null {
  const relPath = normalizeWorkerPath(rawRelPath);
  if (!relPath) return null;
  let realRoot: string;
  try {
    realRoot = realpathNative(root);
  } catch {
    return null;
  }

  const segments = relPath.split('/');
  let current = realRoot;
  let deepestExisting = realRoot;
  let hitMissing = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? '';
    current = join(current, seg);
    if (hitMissing) continue;

    let st;
    try {
      st = lstatSync(current);
    } catch {
      hitMissing = true;
      continue;
    }
    if (st.isSymbolicLink()) return null;
    if (i < segments.length - 1 && !st.isDirectory()) return null;
    deepestExisting = current;
  }

  let realAncestor: string;
  try {
    realAncestor = realpathNative(deepestExisting);
  } catch {
    return null;
  }

  const ancestorRel = relative(realRoot, realAncestor);
  if (isAbsolute(ancestorRel) || ancestorRel === '..' || ancestorRel.startsWith('..' + sep)) {
    return null;
  }
  if (ancestorRel) {
    const canonRel = ancestorRel.split(sep).join('/');
    if (!normalizeWorkerPath(canonRel) || isProtectedPath(canonRel)) {
      return null;
    }
  }

  const target = resolve(realRoot, ...segments);
  const targetRel = relative(realRoot, target);
  if (
    !targetRel ||
    isAbsolute(targetRel) ||
    targetRel === '..' ||
    targetRel.startsWith('..' + sep)
  ) {
    return null;
  }
  return target;
}

/**
 * Adapter for model APIs: any OpenAI-compatible Chat Completions server (OpenAI, Gemini,
 * OpenRouter, Groq, Mistral, DeepSeek, Ollama, LM Studio, vLLM, llama.cpp) or the Anthropic
 * Messages API. Read-only runs return the model's text. Write runs return file edits that the
 * adapter applies inside the task worktree.
 */
export class ApiModelAdapter implements AgentAdapter {
  readonly id: string;
  readonly kind = 'api' as const;
  private readonly options: ApiModelAdapterOptions;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly active = new Map<string, ActiveRequest>();

  constructor(options: ApiModelAdapterOptions) {
    this.options = options;
    this.id = options.id;
    const cleaned = stripTrailingSlashes(options.baseUrl.trim());
    if (!parseApiBaseUrl(cleaned)) {
      throw new Error(`Invalid API base URL for provider "${options.id}".`);
    }
    this.baseUrl = cleaned;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private get isLocal(): boolean {
    const parsed = parseApiBaseUrl(this.baseUrl);
    return parsed !== null && isLoopbackHost(parsed.host);
  }

  private async resolveKey(): Promise<string | null> {
    const stored = await this.options.getStoredKey?.();
    if (stored && stored.trim()) return stored.trim();
    const envName = this.options.apiKeyEnv?.trim();
    const fromEnv = envName ? process.env[envName] : undefined;
    return fromEnv && fromEnv.trim() ? fromEnv.trim() : null;
  }

  private headers(key: string | null): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.protocol === 'anthropic') {
      headers['anthropic-version'] = ANTHROPIC_API_VERSION;
      if (key) headers['x-api-key'] = key;
    } else if (key) {
      headers.authorization = `Bearer ${key}`;
    }
    return headers;
  }

  private keyHint(): string {
    const env = this.options.apiKeyEnv?.trim();
    return env
      ? `Store a key in Settings or set the ${env} environment variable.`
      : 'Store a key in Settings.';
  }

  async probe(): Promise<CapabilityReport> {
    const base: Omit<CapabilityReport, 'status' | 'message'> = {
      provider: this.id,
      kind: 'api',
      label: this.options.label,
      binaryPath: this.baseUrl,
      cliVersion:
        this.options.protocol === 'anthropic' ? 'Anthropic Messages API' : 'OpenAI-compatible API',
      model: this.options.model.trim() || null,
      models: [],
      supportsHeadless: true,
      supportsJsonStream: false,
      supportsResume: false,
      supportsWorkdirFlag: false,
      detectedFlags: [],
      checkedAt: new Date().toISOString(),
    };

    const key = await this.resolveKey();
    if (!key && !this.isLocal) {
      return { ...base, status: 'auth_required', message: `No API key. ${this.keyHint()}` };
    }

    const url =
      this.options.protocol === 'anthropic'
        ? `${this.baseUrl}/models?limit=1000`
        : `${this.baseUrl}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.probeTimeoutMs ?? 10_000);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: this.headers(key),
        signal: controller.signal,
      });
      const body = await readCappedText(res, 4 * 1024 * 1024);
      if (res.status === 401 || res.status === 403) {
        return {
          ...base,
          status: 'auth_required',
          message: `The endpoint rejected the API key (HTTP ${res.status}). ${this.keyHint()}`,
        };
      }
      if (res.status === 404) {
        return {
          ...base,
          status: 'error',
          message: 'GET /models returned 404. Check the base URL; it usually ends in /v1.',
        };
      }
      if (!res.ok) {
        return {
          ...base,
          status: 'error',
          message: `GET /models returned HTTP ${res.status}: ${sanitizeStreamText(errorMessageFromBody(body), 300)}`,
        };
      }

      let models: string[] = [];
      try {
        const parsed = JSON.parse(body) as { data?: unknown; models?: unknown };
        const list = Array.isArray(parsed.data)
          ? parsed.data
          : Array.isArray(parsed.models)
            ? parsed.models
            : [];
        models = list
          .map((m) =>
            m && typeof m === 'object'
              ? ((m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name)
              : m,
          )
          .filter((m): m is string => typeof m === 'string' && m.length > 0)
          .map((m) => m.replace(/^models\//, ''))
          .slice(0, 300);
      } catch {
        models = [];
      }

      const model = this.options.model.trim();
      if (!model) {
        return {
          ...base,
          models,
          status: 'not_configured',
          message:
            models.length > 0
              ? `Connected. Choose one of the ${models.length} models this endpoint offers.`
              : 'Connected. Enter the model name to use.',
        };
      }
      const listed = models.length === 0 || looseModelMatch(model, models);
      return {
        ...base,
        models,
        status: 'available',
        message: listed
          ? `Connected. Uses model "${model}".`
          : `Connected, but "${model}" is not in this endpoint's model list. Runs may fail with model_unavailable.`,
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return {
        ...base,
        status: 'error',
        message: aborted
          ? `No response from ${this.baseUrl} within ${Math.round((this.options.probeTimeoutMs ?? 10_000) / 1000)}s.`
          : `Cannot reach ${this.baseUrl}${this.isLocal ? '. Is the local model server running?' : '.'} ${sanitizeStreamText(err instanceof Error ? err.message : String(err), 200)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async start(
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<AgentRunHandle> {
    const previous = this.active.get(request.runId);
    if (previous) {
      previous.cancelled = true;
      previous.controller.abort();
    }
    const controller = new AbortController();
    const state: ActiveRequest = { controller, cancelled: false };
    this.active.set(request.runId, state);
    const startedAt = Date.now();
    let seq = 0;
    let timedOut = false;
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
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.task.timeoutSeconds * 1000);

    try {
      emitNext('started', {
        provider: this.id,
        model: this.options.model,
        endpoint: this.baseUrl,
        readOnly: Boolean(request.readOnly),
      });
    } catch (err) {
      clearTimeout(timer);
      this.active.delete(request.runId);
      throw err;
    }

    const finish = (
      status: AgentRunOutcome['status'],
      errorClass: FailureClass | null,
      finalText: string,
      message: string,
    ): AgentRunOutcome => {
      clearTimeout(timer);
      this.active.delete(request.runId);
      const durationMs = Date.now() - startedAt;
      const safeMessage = sanitizeStreamText(message, 1000);
      if (status === 'succeeded') {
        emitNext('completed', { durationMs });
      } else if (status === 'cancelled') {
        emitNext('cancelled', { durationMs });
      } else {
        emitNext('failed', { errorClass, message: safeMessage, durationMs });
      }
      return {
        runId: request.runId,
        status,
        exitCode: status === 'succeeded' ? 0 : null,
        errorClass,
        providerSessionId: null,
        finalText,
        stderrSummary: status === 'succeeded' ? '' : safeMessage,
        durationMs,
      };
    };

    const done = (async (): Promise<AgentRunOutcome> => {
      try {
        const model = this.options.model.trim();
        if (!model) {
          return finish(
            'failed',
            'model_unavailable',
            '',
            `No model is selected for ${this.options.label}.`,
          );
        }
        const key = await this.resolveKey();
        if (!key && !this.isLocal) {
          return finish(
            'failed',
            'auth_required',
            '',
            `No API key for ${this.options.label}. ${this.keyHint()}`,
          );
        }

        const snapshot = await buildRepositorySnapshot(
          request.task.worktreePath,
          request.task.fileHints ?? [],
          controller.signal,
        );
        const userContent = snapshot ? `${request.prompt}\n\n${snapshot}` : request.prompt;
        emitNext('progress', { stage: 'request', model, promptChars: userContent.length });

        const { text, truncated } = await this.complete(
          request.readOnly ? READ_ONLY_SYSTEM_PROMPT : WORKER_SYSTEM_PROMPT,
          userContent,
          key,
          controller.signal,
        );
        emitNext('output', { text: sanitizeStreamText(text, 4000) });

        if (request.readOnly) {
          return finish('succeeded', null, text, '');
        }
        return this.applyEdits(request, text, truncated, emitNext, finish);
      } catch (err) {
        if (state.cancelled) return finish('cancelled', 'cancelled', '', 'Cancelled.');
        if (timedOut) {
          return finish(
            'timed_out',
            'timeout',
            '',
            `No response within ${request.task.timeoutSeconds}s.`,
          );
        }
        if (err instanceof ApiRequestError)
          return finish('failed', err.errorClass, '', err.message);
        const message = err instanceof Error ? err.message : String(err);
        return finish(
          'failed',
          'internal_error',
          '',
          `Request to ${this.baseUrl} failed: ${message}`,
        );
      }
    })();

    return { runId: request.runId, pid: null, done };
  }

  async cancel(runId: string): Promise<void> {
    const state = this.active.get(runId);
    if (state) {
      state.cancelled = true;
      state.controller.abort();
    }
  }

  private async complete(
    system: string,
    user: string,
    key: string | null,
    signal: AbortSignal,
  ): Promise<{ text: string; truncated: boolean }> {
    const model = this.options.model.trim();
    const anthropic = this.options.protocol === 'anthropic';
    const url = anthropic ? `${this.baseUrl}/messages` : `${this.baseUrl}/chat/completions`;
    // OpenAI-protocol requests omit token limits and sampling parameters: reasoning models
    // reject `max_tokens` and non-default `temperature`, and servers default to the model limit.
    const body = anthropic
      ? {
          model,
          max_tokens: this.options.maxOutputTokens ?? 16_384,
          system,
          messages: [{ role: 'user', content: user }],
        }
      : {
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        };

    const res = await this.fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: this.headers(key),
      body: JSON.stringify(body),
      signal,
    });
    const raw = await readCappedText(res, MAX_RESPONSE_BYTES);
    if (!res.ok) {
      const message = sanitizeStreamText(errorMessageFromBody(raw), 600);
      throw new ApiRequestError(
        classifyHttpStatus(res.status, message),
        `HTTP ${res.status} from ${this.options.label}: ${message}`,
        res.status,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ApiRequestError('invalid_output', 'The endpoint returned a non-JSON response.');
    }

    if (anthropic) {
      const msg = parsed as { content?: unknown; stop_reason?: unknown };
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const text = blocks
        .filter(
          (b): b is { type: string; text: string } =>
            Boolean(b) &&
            typeof b === 'object' &&
            (b as { type?: unknown }).type === 'text' &&
            typeof (b as { text?: unknown }).text === 'string',
        )
        .map((b) => b.text)
        .join('');
      return { text, truncated: msg.stop_reason === 'max_tokens' };
    }

    const completion = parsed as {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
    };
    const choice = completion.choices?.[0];
    const content = choice?.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                part &&
                typeof part === 'object' &&
                typeof (part as { text?: unknown }).text === 'string'
                  ? (part as { text: string }).text
                  : '',
              )
              .join('')
          : '';
    if (!choice) {
      throw new ApiRequestError('invalid_output', 'The endpoint returned no completion choices.');
    }
    return { text, truncated: choice.finish_reason === 'length' };
  }

  private applyEdits(
    request: AgentRunRequest,
    text: string,
    truncated: boolean,
    emitNext: (type: AgentEvent['type'], payload: Record<string, unknown>) => void,
    finish: (
      status: AgentRunOutcome['status'],
      errorClass: FailureClass | null,
      finalText: string,
      message: string,
    ) => AgentRunOutcome,
  ): AgentRunOutcome {
    const parsed = ApiWorkerResponseSchema.safeParse(extractJson(text));
    if (!parsed.success) {
      const hint = truncated
        ? ' The response hit the output token limit; raise it in Settings or split the task.'
        : '';
      return finish(
        'failed',
        'invalid_output',
        text,
        `The model did not return the required JSON edit format.${hint}`,
      );
    }

    const root = realpathNative(request.task.worktreePath);
    const planned: Array<{
      path: string;
      target: string;
      action: 'write' | 'delete';
      content: string;
    }> = [];
    const rejected: string[] = [];
    let totalBytes = 0;
    for (const file of parsed.data.files) {
      const relPath = normalizeWorkerPath(file.path);
      const target = relPath ? resolveInsideRoot(root, relPath) : null;
      if (!relPath || !target) {
        rejected.push(file.path);
        continue;
      }
      try {
        const existing = lstatSync(target);
        if (existing.isSymbolicLink() || (existing.isFile() && existing.nlink > 1)) {
          rejected.push(file.path);
          continue;
        }
      } catch {
        // Non-existent target is fine for write or no-op delete.
      }
      if (file.action === 'write' && file.content === undefined) {
        return finish('failed', 'invalid_output', text, `No content given for ${relPath}.`);
      }
      const content = file.content ?? '';
      totalBytes += Buffer.byteLength(content, 'utf8');
      planned.push({ path: relPath, target, action: file.action, content });
    }
    if (rejected.length > 0) {
      return finish(
        'failed',
        'unsafe_action',
        text,
        `Refused edits to disallowed paths: ${rejected.slice(0, 10).join(', ')}. No files were changed.`,
      );
    }
    if (totalBytes > MAX_TOTAL_WRITE_BYTES) {
      return finish(
        'failed',
        'unsafe_action',
        text,
        'The proposed edits exceed the 8 MB limit. No files were changed.',
      );
    }

    const rollback: Array<{ target: string; prior: Buffer | null }> = [];
    const changedPaths: string[] = [];
    try {
      for (const edit of planned) {
        if (!resolveInsideRoot(root, edit.path)) {
          throw new ApiRequestError(
            'unsafe_action',
            `Path changed during write validation: ${edit.path}`,
          );
        }
        let prior: Buffer | null = null;
        try {
          const st = lstatSync(edit.target);
          if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) {
            throw new ApiRequestError('unsafe_action', `Unsafe link detected at ${edit.path}`);
          }
          if (st.isFile()) prior = readFileSync(edit.target);
        } catch (err) {
          if (err instanceof ApiRequestError) throw err;
        }
        if (edit.action === 'delete') {
          if (prior !== null && statSync(edit.target).isFile()) {
            unlinkSync(edit.target);
            rollback.push({ target: edit.target, prior });
            changedPaths.push(edit.path);
          }
          continue;
        }
        mkdirSync(dirname(edit.target), { recursive: true });
        writeFileSync(edit.target, edit.content, 'utf8');
        rollback.push({ target: edit.target, prior });
        changedPaths.push(edit.path);
      }
    } catch (err) {
      for (let i = rollback.length - 1; i >= 0; i -= 1) {
        const entry = rollback[i];
        if (!entry) continue;
        try {
          if (entry.prior === null) {
            rmSync(entry.target, { force: true });
          } else {
            writeFileSync(entry.target, entry.prior);
          }
        } catch {
          // Best-effort rollback
        }
      }
      if (err instanceof ApiRequestError) {
        return finish('failed', err.errorClass, text, err.message);
      }
      const message = err instanceof Error ? err.message : String(err);
      return finish('failed', 'internal_error', text, `Failed to apply edits: ${message}`);
    }
    emitNext('artifact', { changedPaths, summary: sanitizeStreamText(parsed.data.summary, 1000) });

    const report: WorkerReport = {
      changedPaths,
      commitSha: null,
      testResults: [],
      blockers: parsed.data.blockers,
      unresolvedRisks: parsed.data.unresolvedRisks,
      citedPacketIds: [],
      proposedContext: parsed.data.proposedContext,
    };
    return finish('succeeded', null, JSON.stringify(report), '');
  }
}
