/**
 * Pure sanitization and secret-redaction utilities.
 * Zero Node/Electron dependencies so safe in contracts, renderer, core, and adapters.
 */

// Strip ANSI/C1 CSI, OSC, DCS, and C0/C1 control characters (except \n, \r, \t).
const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /(?:\x1B\[|\x9B)[0-?]*[ -/]*[@-~]|\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|[PX^_][^\x1B]*\x1B\\|[@-Z\\-_])/g;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

const PEM_BEGIN_REGEX = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const PEM_END_REGEX = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;

const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_FIELD_REGEX =
  /(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|secret|password|passphrase|private[_-]?key|credential|cookie|authorization)/i;

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

const SECRET_RULES: readonly RedactionRule[] = [
  // Anthropic keys
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:ANTHROPIC_KEY]',
  },
  // OpenRouter keys
  {
    pattern: /\bsk-or-(?:v1-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:OPENROUTER_KEY]',
  },
  // OpenAI keys (sk-..., sk-proj-...)
  {
    pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:OPENAI_KEY]',
  },
  // Stripe live/restricted keys
  {
    pattern: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g,
    replacement: '[REDACTED:STRIPE_KEY]',
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: '[REDACTED:GOOGLE_API_KEY]',
  },
  // GitHub tokens
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED:GITHUB_PAT]',
  },
  // GitLab, HuggingFace, Groq, Slack, npm tokens
  {
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:GITLAB_TOKEN]',
  },
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED:HF_TOKEN]',
  },
  {
    pattern: /\bgsk_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED:GROQ_KEY]',
  },
  {
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{16,}\b/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED:NPM_TOKEN]',
  },
  // AWS access key IDs (permanent & STS temporary)
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_ACCESS_KEY]',
  },
  // URL userinfo credentials (e.g., postgres://user:pass@host)
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replacement: '$1[REDACTED:SECRET]$3',
  },
  // Bearer & Basic authorization headers
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: '$1[REDACTED:BEARER_TOKEN]',
  },
  {
    pattern: /\b(Basic\s+)[A-Za-z0-9+/=]{16,}/gi,
    replacement: '$1[REDACTED:BASIC_AUTH]',
  },
  // Cookie / Set-Cookie headers
  {
    pattern: /\b((?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi,
    replacement: '$1[REDACTED:COOKIE]',
  },
  // JWTs
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:JWT]',
  },
  // Generic env-style, hyphenated-header, and JSON-quoted secret assignments
  {
    pattern:
      /(["']?[A-Za-z0-9_-]*(?:api[-_]?key|auth[-_]?token|access[-_]?token|secret[-_]?key|client[-_]?secret|webhook[-_]?secret|private[-_]?key|passphrase|password)["']?\s*[:=]\s*["']?)([^\s"',}]{8,})(["']?)/gi,
    replacement: '$1[REDACTED:SECRET]$3',
  },
];

/** Single-pass, linear-time PEM private key redaction (avoids quadratic backtracking). */
function redactPemBlocks(input: string): string {
  if (!input.includes('PRIVATE KEY-----')) return input;
  const out: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const slice = input.slice(cursor);
    const begin = PEM_BEGIN_REGEX.exec(slice);
    if (!begin) {
      out.push(slice);
      break;
    }
    const beginStart = cursor + begin.index;
    const afterBegin = beginStart + begin[0].length;
    out.push(input.slice(cursor, beginStart));
    const end = PEM_END_REGEX.exec(input.slice(afterBegin));
    out.push('[REDACTED:PRIVATE_KEY]');
    if (!end) {
      // Unterminated PEM block: redact the rest of the buffer rather than leaking key bytes.
      break;
    }
    cursor = afterBegin + end.index + end[0].length;
  }
  return out.join('');
}

export function stripTerminalEscapes(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, '').replace(CONTROL_CHAR_REGEX, '');
}

export function redactSecrets(input: string): string {
  let out = redactPemBlocks(input);
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

export function sanitizeStreamText(input: string, maxLength = 32_768): string {
  // Bound input prior to regex scanning to prevent excessive CPU work on huge outputs.
  const scanCap = Math.max(maxLength * 2, 131_072);
  const preTrimmed = input.length > scanCap ? input.slice(0, scanCap) : input;
  const wasPreTrimmed = input.length > scanCap;
  const cleaned = redactSecrets(stripTerminalEscapes(preTrimmed));
  if (!wasPreTrimmed && cleaned.length <= maxLength) {
    return cleaned;
  }
  const omitted = wasPreTrimmed ? input.length - maxLength : cleaned.length - maxLength;
  return `${cleaned.slice(0, maxLength)}…[truncated ${Math.max(0, omitted)} chars]`;
}

/**
 * Stateful line sanitizer that redacts multi-line PEM private keys across streamed chunks.
 */
export function createStreamingLineSanitizer(maxLength = 32_768): (line: string) => string {
  let inPemBlock = false;
  return (line: string): string => {
    const stripped = stripTerminalEscapes(line);
    if (inPemBlock) {
      if (PEM_END_REGEX.test(stripped)) {
        inPemBlock = false;
      }
      return '[REDACTED:PRIVATE_KEY]';
    }
    const begin = PEM_BEGIN_REGEX.exec(stripped);
    if (begin) {
      const endAfterBegin = PEM_END_REGEX.test(stripped.slice(begin.index + begin[0].length));
      if (!endAfterBegin) {
        inPemBlock = true;
        const prefix = stripped.slice(0, begin.index);
        return sanitizeStreamText(`${prefix}[REDACTED:PRIVATE_KEY]`, maxLength);
      }
    }
    return sanitizeStreamText(stripped, maxLength);
  };
}

function setSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (DANGEROUS_OBJECT_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizePayloadValue(
  value: unknown,
  depth: number,
  options: { maxDepth: number; maxArray: number; maxString: number },
  seen: WeakSet<object>,
): unknown {
  if (depth > options.maxDepth) {
    return '[max-depth]';
  }
  if (typeof value === 'string') {
    return options.maxString === Infinity
      ? redactSecrets(stripTerminalEscapes(value))
      : sanitizeStreamText(value, options.maxString);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = options.maxArray === Infinity ? value : value.slice(0, options.maxArray);
      return items.map((item) => sanitizePayloadValue(item, depth + 1, options, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_FIELD_REGEX.test(k)) {
        setSafeProp(out, k, '[REDACTED:FIELD]');
      } else {
        setSafeProp(out, k, sanitizePayloadValue(v, depth + 1, options, seen));
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeUnknownPayload(value: unknown, depth = 0): unknown {
  return sanitizePayloadValue(
    value,
    depth,
    { maxDepth: 8, maxArray: 200, maxString: 16_384 },
    new WeakSet(),
  );
}

/** Redacts secrets & control characters recursively without truncating export payloads. */
export function redactPayloadSecrets(value: unknown): unknown {
  return sanitizePayloadValue(
    value,
    0,
    { maxDepth: 64, maxArray: Infinity, maxString: Infinity },
    new WeakSet(),
  );
}
