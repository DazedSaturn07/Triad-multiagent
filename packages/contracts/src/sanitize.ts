/**
 * Pure sanitization and secret-redaction utilities.
 * Zero Node/Electron dependencies so safe in contracts, renderer, core, and adapters.
 */

// Strip ANSI CSI, OSC, DCS, and C0 control characters (except \n, \r, \t).
const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[PX^_][^\x1B]*\x1B\\|[@-Z\\-_])/g;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

const SECRET_RULES: readonly RedactionRule[] = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  // Anthropic keys
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:ANTHROPIC_KEY]',
  },
  // OpenAI keys (sk-..., sk-proj-...)
  {
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:OPENAI_KEY]',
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
  // AWS access key IDs
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_ACCESS_KEY]',
  },
  // Bearer tokens in headers/logs
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: '$1[REDACTED:BEARER_TOKEN]',
  },
  // JWTs
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:JWT]',
  },
  // Generic env-style secret assignments
  {
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD)\s*[:=]\s*["']?)([^\s"']{8,})(["']?)/gi,
    replacement: '$1[REDACTED:SECRET]$3',
  },
];

export function stripTerminalEscapes(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, '').replace(CONTROL_CHAR_REGEX, '');
}

export function redactSecrets(input: string): string {
  let out = input;
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

export function sanitizeStreamText(input: string, maxLength = 32_768): string {
  const cleaned = redactSecrets(stripTerminalEscapes(input));
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLength)}…[truncated ${cleaned.length - maxLength} chars]`;
}

export function sanitizeUnknownPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return '[max-depth]';
  }
  if (typeof value === 'string') {
    return sanitizeStreamText(value, 16_384);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => sanitizeUnknownPayload(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(?:api[_-]?key|token|secret|password|cookie|authorization)/i.test(k)) {
        out[k] = '[REDACTED:FIELD]';
      } else {
        out[k] = sanitizeUnknownPayload(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}
