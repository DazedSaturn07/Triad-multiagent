/** Paths that workers must never create or modify. Matching is case-insensitive. */
const PROTECTED_PATH_REGEXES: readonly RegExp[] = [
  /(?:^|\/)\.env(?:[._-][^/]*)?$/i,
  /(?:^|\/)\.envrc$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)id_(?:rsa|dsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /(?:^|\/)\.aws\/(?:credentials|config)$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.yarnrc(?:\.[^/]*)?$/i,
  /(?:^|\/)\.pnpmrc$/i,
  /(?:^|\/)\.pypirc$/i,
  /(?:^|\/)\.netrc$/i,
  /(?:^|\/)\.git-credentials$/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.docker\/config\.json$/i,
  /\.(?:pem|key|p12|pfx)$/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.triad(?:\/|$)/i,
  /(?:^|\/)\.gitattributes$/i,
  /(?:^|\/)\.gitmodules$/i,
];

function canonicalizeForProtectionCheck(filePath: string): string {
  const segments = filePath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => {
      // Strip NTFS alternate data streams and trailing dots/spaces solely for protection checks.
      const stream = segment.indexOf(':');
      let end = stream < 0 ? segment.length : stream;
      while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' ')) end--;
      return segment.slice(0, end);
    })
    .filter((segment) => segment !== '' && segment !== '.');
  return segments.join('/');
}

/** Comparison key for planning and leasing only. Never use this to authorize file access. */
export function normalizeOwnershipHint(hint: string): string {
  return hint
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.')
    .join('/')
    .toLowerCase();
}

export function ownershipHintsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function isProtectedPath(filePath: string): boolean {
  if (typeof filePath !== 'string') return true;
  const rawNormalized = filePath.replace(/\\/g, '/').replace(/\/+/g, '/');
  const checkNormalized = canonicalizeForProtectionCheck(filePath);
  return PROTECTED_PATH_REGEXES.some((re) => re.test(rawNormalized) || re.test(checkNormalized));
}

/**
 * Normalizes a repository-relative path proposed by a model. Returns null for absolute paths,
 * drive letters, parent traversal, the `.git` directory, Triad's own data directory, Windows
 * device/8.3 aliases, bidi/control characters, and protected paths. Uses forward slashes.
 */
export function normalizeWorkerPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (!raw || raw.length > 400) return null;
  // Reject leading/trailing whitespace instead of trimming silently (avoids trailing-space aliasing).
  if (raw !== raw.trim()) return null;
  const slashed = raw.replace(/\\/g, '/');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F\u202A-\u202E\u2066-\u2069<>:"|?*]/.test(slashed)) {
    return null;
  }
  if (slashed.startsWith('/')) return null;
  const segments = slashed.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (segment === '..') return null;
    const lower = segment.toLowerCase();
    if (lower === '.git' || lower === '.triad') return null;
    // Windows ignores trailing dots and spaces, which can alias protected names.
    if (/[. ]$/.test(segment)) return null;
    // Reject NTFS 8.3 short-name aliases (e.g., GIT~1, TRIAD~1, ENV~1).
    if (/~\d+(?:\.[^.]*)?$/.test(segment)) return null;
    // Windows device names can remain reserved with spaces before an extension.
    const stem = segment.split('.')[0]?.trimEnd();
    if (
      stem &&
      /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem)
    ) {
      return null;
    }
  }
  const normalized = segments.join('/');
  return isProtectedPath(normalized) ? null : normalized;
}
