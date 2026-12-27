import {
  sanitizeStreamText,
  sanitizeUnknownPayload,
  type AgentEventType,
  type FailureClass,
} from '@triad/contracts';

export interface ParsedProviderLine {
  readonly type: AgentEventType;
  readonly text?: string;
  readonly finalResponse?: string;
  readonly terminalError?: string;
  readonly clearTerminalError?: boolean;
  readonly providerEventId?: string | null;
  readonly sessionId?: string | null;
  readonly payload: Record<string, unknown>;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

/**
 * Parses a single stdout line from `codex exec --json`.
 * Never fabricates structured events on malformed JSON; degrades cleanly to bounded text output.
 */
export function parseCodexLine(rawLine: string): ParsedProviderLine {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{')) {
    const clean = sanitizeStreamText(rawLine, 8192);
    return { type: 'output', text: clean, payload: { stream: 'stdout', text: clean } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const clean = sanitizeStreamText(rawLine, 8192);
    return {
      type: 'output',
      text: clean,
      payload: { stream: 'stdout', text: clean, parseFallback: true },
    };
  }

  const obj = asRecord(parsed);
  if (!obj) {
    const clean = sanitizeStreamText(rawLine, 8192);
    return { type: 'output', text: clean, payload: { stream: 'stdout', text: clean } };
  }

  const evtType = pickString(obj, 'type') ?? '';
  const eventId = pickString(obj, 'id', 'event_id');
  const sessionId = pickString(obj, 'thread_id', 'session_id');
  const safeObj = sanitizeUnknownPayload(obj) as Record<string, unknown>;

  if (evtType === 'thread.started' || evtType === 'session.started') {
    return {
      type: 'progress',
      sessionId,
      providerEventId: eventId,
      payload: { stage: evtType, sessionId, raw: safeObj },
    };
  }

  if (evtType === 'error' || evtType === 'turn.failed') {
    const msg = pickString(obj, 'message', 'error') ?? sanitizeStreamText(trimmed, 1024);
    const cleanMsg = sanitizeStreamText(msg, 4096);
    return {
      type: 'failed',
      text: cleanMsg,
      terminalError: cleanMsg,
      providerEventId: eventId,
      payload: { message: cleanMsg, raw: safeObj },
    };
  }

  if (evtType === 'item.completed' || evtType === 'message') {
    const item = asRecord(obj.item);
    const text =
      (item ? pickString(item, 'text', 'content') : null) ??
      pickString(obj, 'text', 'content', 'message') ??
      '';
    const cleanText = sanitizeStreamText(text, 16_384);
    return {
      type: 'output',
      text: cleanText,
      ...(item?.type === 'agent_message' && cleanText ? { finalResponse: cleanText } : {}),
      providerEventId: eventId,
      payload: { text: cleanText, itemType: item ? pickString(item, 'type') : null, raw: safeObj },
    };
  }

  if (evtType === 'turn.completed') {
    return {
      type: 'progress',
      providerEventId: eventId,
      payload: { stage: 'turn.completed', raw: safeObj },
    };
  }

  return {
    type: 'progress',
    sessionId,
    providerEventId: eventId,
    payload: { stage: evtType || 'event', raw: safeObj },
  };
}

/**
 * Parses a single stdout line from `claude -p --output-format stream-json`.
 */
export function parseClaudeLine(rawLine: string): ParsedProviderLine {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{')) {
    const clean = sanitizeStreamText(rawLine, 8192);
    return { type: 'output', text: clean, payload: { stream: 'stdout', text: clean } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const clean = sanitizeStreamText(rawLine, 8192);
    return {
      type: 'output',
      text: clean,
      payload: { stream: 'stdout', text: clean, parseFallback: true },
    };
  }

  const obj = asRecord(parsed);
  if (!obj) {
    const clean = sanitizeStreamText(rawLine, 8192);
    return { type: 'output', text: clean, payload: { stream: 'stdout', text: clean } };
  }

  const evtType = pickString(obj, 'type') ?? '';
  const eventId = pickString(obj, 'uuid', 'id');
  const sessionId = pickString(obj, 'session_id');
  const safeObj = sanitizeUnknownPayload(obj) as Record<string, unknown>;

  if (evtType === 'system') {
    return {
      type: 'progress',
      sessionId,
      providerEventId: eventId,
      payload: { stage: pickString(obj, 'subtype') ?? 'system', sessionId, raw: safeObj },
    };
  }

  if (evtType === 'assistant') {
    const msg = asRecord(obj.message);
    let text: string;
    if (msg && Array.isArray(msg.content)) {
      text = msg.content
        .map((c) => {
          const rec = asRecord(c);
          return rec && typeof rec.text === 'string' ? rec.text : '';
        })
        .filter(Boolean)
        .join('\n');
    } else {
      text = pickString(obj, 'text', 'result') ?? '';
    }
    const cleanText = sanitizeStreamText(text, 16_384);
    return {
      type: 'output',
      text: cleanText,
      sessionId,
      providerEventId: eventId,
      payload: { text: cleanText, raw: safeObj },
    };
  }

  if (evtType === 'result') {
    const isError = obj.is_error === true;
    const resultText = sanitizeStreamText(pickString(obj, 'result', 'error') ?? '', 16_384);
    return {
      type: isError ? 'failed' : 'output',
      text: resultText,
      ...(isError ? { terminalError: resultText || 'Claude reported an error result.' } : {}),
      sessionId,
      providerEventId: eventId,
      payload: { text: resultText, isError, raw: safeObj },
    };
  }

  return {
    type: 'progress',
    sessionId,
    providerEventId: eventId,
    payload: { stage: evtType || 'event', raw: safeObj },
  };
}

/**
 * Parses a single stdout line from `gemini -o stream-json`.
 */
export function parseGeminiLine(rawLine: string): ParsedProviderLine {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{')) {
    const clean = sanitizeStreamText(rawLine, 8192);
    return { type: 'output', text: clean, payload: { stream: 'stdout', text: clean } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const clean = sanitizeStreamText(rawLine, 8192);
    return {
      type: 'output',
      text: clean,
      payload: { stream: 'stdout', text: clean, parseFallback: true },
    };
  }

  const obj = asRecord(parsed);
  if (!obj) {
    const clean = sanitizeStreamText(rawLine, 8192);
    return { type: 'output', text: clean, payload: { stream: 'stdout', text: clean } };
  }

  const evtType = pickString(obj, 'type') ?? '';
  const eventId = pickString(obj, 'id', 'event_id');
  const sessionId = pickString(obj, 'session_id');
  const safeObj = sanitizeUnknownPayload(obj) as Record<string, unknown>;

  if (evtType === 'init') {
    return {
      type: 'progress',
      sessionId,
      providerEventId: eventId,
      payload: { stage: 'init', sessionId, raw: safeObj },
    };
  }

  if (evtType === 'message') {
    const role = pickString(obj, 'role');
    const text = sanitizeStreamText(pickString(obj, 'content', 'text') ?? '', 16_384);
    return {
      type: 'output',
      ...(role !== 'user' ? { text } : {}),
      sessionId,
      providerEventId: eventId,
      payload: { role, text, raw: safeObj },
    };
  }

  if (evtType === 'tool_use') {
    return {
      type: 'tool_request',
      sessionId,
      providerEventId: eventId,
      payload: { toolName: pickString(obj, 'tool_name', 'name'), raw: safeObj },
    };
  }

  if (evtType === 'error') {
    const msg = sanitizeStreamText(pickString(obj, 'message', 'error') ?? trimmed, 4096);
    return {
      type: 'failed',
      text: msg,
      terminalError: msg,
      sessionId,
      providerEventId: eventId,
      payload: { message: msg, raw: safeObj },
    };
  }

  if (evtType === 'result') {
    const status = pickString(obj, 'status');
    const isError = status === 'error';
    const text = sanitizeStreamText(
      pickString(obj, 'response', 'content', 'text', 'error') ?? '',
      16_384,
    );
    return {
      type: isError ? 'failed' : 'output',
      text,
      ...(isError ? { terminalError: text || 'Gemini reported an error result.' } : {}),
      sessionId,
      providerEventId: eventId,
      payload: { status, text, raw: safeObj },
    };
  }

  return {
    type: 'progress',
    sessionId,
    providerEventId: eventId,
    payload: { stage: evtType || 'event', raw: safeObj },
  };
}

export function classifyProviderFailure(params: {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
  cancelled: boolean;
}): FailureClass {
  if (params.cancelled) return 'cancelled';
  if (params.timedOut) return 'timeout';

  // Prefer stderr and structured JSON error messages so normal stdout text cannot disable healthy providers.
  const structuredError = extractProviderErrorMessage(params.stderr, params.stdout) ?? '';
  const combined = `${params.stderr}\n${structuredError}`.toLowerCase();
  if (
    /(model_not_found|model is not supported|model not found|model does not exist|unknown model|invalid model|no such model|model ["'][^"'\n]{1,120}["'] not found|not_found_error[^\n]{0,80}model)/.test(
      combined,
    )
  ) {
    return 'model_unavailable';
  }
  if (/(unsupported_client|client is no longer supported)/.test(combined)) {
    return 'auth_required';
  }
  if (
    /(not logged in|login required|authentication|unauthorized|invalid api key|invalid x-api-key|incorrect api key|expired token|\b401\b|auth required|please sign in|permission_denied)/.test(
      combined,
    )
  ) {
    return 'auth_required';
  }
  if (
    /(rate limit|too many requests|\b429\b|quota exceeded|resource_exhausted|insufficient_quota|usage limit|overloaded_error|credit balance)/.test(
      combined,
    )
  ) {
    return 'quota_or_rate_limit';
  }
  if (params.exitCode === 127 || /enoent|not recognized|command not found/.test(combined)) {
    return 'binary_missing';
  }
  return 'internal_error';
}

function messageFromJson(value: unknown, depth = 0): string | null {
  if (depth > 4 || value === null || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  for (const key of ['error', 'detail']) {
    const nested = obj[key];
    if (typeof nested === 'string' && nested.trim()) return unwrapJsonMessage(nested, depth);
    const inner = messageFromJson(nested, depth + 1);
    if (inner) return inner;
  }
  const message = obj.message;
  return typeof message === 'string' && message.trim() ? unwrapJsonMessage(message, depth) : null;
}

function unwrapJsonMessage(text: string, depth: number): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      return messageFromJson(JSON.parse(trimmed), depth + 1) ?? trimmed;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Picks the most useful human-readable error from provider output: a JSON error message,
 * a `reasonMessage` field, or the first stderr line that mentions an error. MCP and OAuth
 * refresh noise from optional CLI plugins is skipped.
 */
export function extractProviderErrorMessage(stderr: string, stdout: string): string | null {
  const clip = (s: string) => sanitizeStreamText(s.replace(/\s+/g, ' ').trim(), 400);
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const isErrorLine =
        parsed !== null &&
        typeof parsed === 'object' &&
        ('error' in parsed || /error|fail/i.test(String((parsed as { type?: unknown }).type)));
      const message = isErrorLine ? messageFromJson(parsed) : null;
      if (message) return clip(message);
    } catch {
      // Not JSON; keep scanning.
    }
  }
  const reason = /reasonMessage['"]?\s*[:=]\s*['"]([^'"\n]{8,400})['"]/.exec(stderr);
  if (reason?.[1]) return clip(reason[1]);
  const errorLine = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /\berror\b/i.test(l) && !/rmcp|mcp|oauth tokens for server/i.test(l));
  return errorLine ? clip(errorLine) : null;
}

/** Antigravity emits one terminal result per stdin user event. */
export function parseAntigravityLine(rawLine: string): ParsedProviderLine {
  let event: Record<string, unknown> | null;
  try {
    event = asRecord(JSON.parse(rawLine));
  } catch {
    return { type: 'progress', payload: { parseFallback: true } };
  }

  if (event?.event === 'result') {
    const result = asRecord(event.result);
    const sessionId = result ? pickString(result, 'conversation_id') : null;
    if (typeof result?.response === 'string' && result.response.trim()) {
      const finalResponse = sanitizeStreamText(result.response, 512_000);
      return {
        type: 'output',
        sessionId,
        finalResponse,
        clearTerminalError: true,
        payload: { stream: 'stdout', text: finalResponse.slice(0, 8192) },
      };
    }
    const message = result ? pickString(result, 'error', 'message') : null;
    return {
      type: 'progress',
      terminalError: sanitizeStreamText(message ?? 'Antigravity returned no final response.', 1024),
      payload: { stage: 'result' },
    };
  }
  if (event?.event === 'error') {
    const error = asRecord(event.error);
    return {
      type: 'progress',
      terminalError: sanitizeStreamText(
        (error && pickString(error, 'message')) ??
          pickString(event, 'error', 'message') ??
          'Antigravity reported an error.',
        1024,
      ),
      payload: { stage: 'error' },
    };
  }
  const step = asRecord(event?.step_update);
  return {
    type: 'progress',
    sessionId: event ? pickString(event, 'conversation_id') : null,
    payload: { stage: step?.step_type ?? event?.event ?? 'unknown' },
  };
}
