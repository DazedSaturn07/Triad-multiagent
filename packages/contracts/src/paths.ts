/** Paths that workers must never create or modify. Matching is case-insensitive. */
const PROTECTED_PATH_REGEXES: readonly RegExp[] = [
  /(?:^|[/\\])\.env(?:\.[^/\\]+)?$/i,
  /(?:^|[/\\])\.ssh(?:[/\\]|$)/i,
  /(?:^|[/\\])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /(?:^|[/\\])\.aws[/\\]credentials$/i,
  /(?:^|[/\\])\.npmrc$/i,
  /(?:^|[/\\])\.git[/\\]config$/i,
];

export function isProtectedPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return PROTECTED_PATH_REGEXES.some((re) => re.test(normalized));
}

/**
 * Normalizes a repository-relative path proposed by a model. Returns null for absolute paths,
 * drive letters, parent traversal, the `.git` directory, Triad's own data directory, and
 * protected paths. Uses forward slashes in the result.
 */
export function normalizeWorkerPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/g, '/');
  // eslint-disable-next-line no-control-regex
  if (!trimmed || trimmed.length > 400 || /[\x00-\x1F<>:"|?*]/.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/')) return null;
  const segments = trimmed.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (segment === '..') return null;
    const lower = segment.toLowerCase();
    if (lower === '.git' || lower === '.triad') return null;
    // Windows ignores trailing dots and spaces, which can alias protected names.
    if (/[. ]$/.test(segment)) return null;
    // Windows device names can remain reserved with spaces before an extension.
    const stem = segment.split('.')[0]?.trimEnd();
    if (stem && /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem)) {
      return null;
    }
  }
  const normalized = segments.join('/');
  return isProtectedPath(normalized) ? null : normalized;
}
