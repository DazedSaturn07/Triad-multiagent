type Tone = 'ok' | 'run' | 'warn' | 'bad' | 'idle';

const TONES: Record<string, Tone> = {
  done: 'ok',
  completed: 'ok',
  verified: 'ok',
  available: 'ok',
  approved: 'ok',
  merged: 'ok',
  succeeded: 'ok',

  executing: 'run',
  running: 'run',
  leased: 'run',
  starting: 'run',
  planning: 'run',
  integration: 'run',
  ready: 'run',

  review: 'warn',
  reviewing: 'warn',
  awaiting_approval: 'warn',
  pending: 'warn',
  proposed: 'warn',
  critiqued: 'warn',
  auth_required: 'warn',
  not_configured: 'warn',
  unsupported: 'warn',
  binary_missing: 'idle',
  blocked: 'warn',
  unknown: 'warn',

  failed: 'bad',
  conflict: 'bad',
  rejected: 'bad',
  timed_out: 'bad',
  test_failed: 'bad',
  error: 'bad',
};

const DOT: Record<Tone, string> = {
  ok: 'bg-ok',
  run: 'bg-run',
  warn: 'bg-warn',
  bad: 'bg-bad',
  idle: 'bg-idle',
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const tone = TONES[status] ?? 'idle';
  return (
    <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-fg-muted">
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${DOT[tone]}`} />
      {label ?? status.replace(/_/g, ' ')}
    </span>
  );
}
