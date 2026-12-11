import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-[var(--triad-accent-ink,#000000)] hover:brightness-110',
  secondary: 'border border-line bg-surface text-fg hover:border-line-strong hover:bg-raised',
  ghost: 'text-fg-muted hover:bg-hover hover:text-fg',
  danger: 'border border-line bg-surface text-bad hover:border-bad/50 hover:bg-bad/10',
};

export function Button({
  variant = 'secondary',
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      type={type}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5 [&_svg]:shrink-0 ${BUTTON_VARIANTS[variant]} ${className}`}
      {...props}
    />
  );
}

/** Two-step destructive action button that asks for an inline confirmation click before running. */
export function ConfirmDangerButton({
  label,
  confirmLabel,
  icon,
  disabled,
  onConfirm,
}: {
  label: string;
  confirmLabel: string;
  icon?: ReactNode;
  disabled?: boolean;
  onConfirm: () => Promise<void> | void;
}) {
  const [arming, setArming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!arming) return;
    const timer = window.setTimeout(() => setArming(false), 5000);
    return () => window.clearTimeout(timer);
  }, [arming]);

  if (!arming) {
    return (
      <Button variant="danger" disabled={disabled || busy} onClick={() => setArming(true)}>
        {icon} {label}
      </Button>
    );
  }

  return (
    <div className="inline-flex items-center gap-1.5">
      <Button
        variant="danger"
        disabled={disabled || busy}
        onClick={async () => {
          setBusy(true);
          try {
            await onConfirm();
          } finally {
            setBusy(false);
            setArming(false);
          }
        }}
      >
        {confirmLabel}
      </Button>
      <Button variant="ghost" disabled={busy} onClick={() => setArming(false)}>
        Keep
      </Button>
    </div>
  );
}

export function PageHeader({
  title,
  meta,
  description,
  actions,
}: {
  title: ReactNode;
  meta?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-3 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{title}</h1>
          {meta}
        </div>
        {description && <p className="max-w-3xl text-sm text-fg-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Section({
  title,
  count,
  description,
  actions,
  children,
  className = '',
}: {
  title: ReactNode;
  count?: number;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`space-y-3 ${className}`}>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            {title}
            {count !== undefined && (
              <span className="font-mono text-2xs font-normal text-fg-subtle tabular-nums">
                {count}
              </span>
            )}
          </h2>
          {description && <p className="text-xs text-fg-muted">{description}</p>}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** Bordered container for tables, logs, and lists. */
export function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`overflow-hidden rounded-lg border border-line bg-surface ${className}`}>
      {children}
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line px-6 py-10 text-center">
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="max-w-md text-xs text-fg-muted">{children}</div>}
    </div>
  );
}

export function Notice({ tone, children }: { tone: 'warn' | 'bad' | 'info'; children: ReactNode }) {
  const bar = tone === 'bad' ? 'bg-bad' : tone === 'warn' ? 'bg-warn' : 'bg-run';
  return (
    <div className="flex gap-3 rounded-md border border-line bg-raised px-3 py-2.5 text-xs text-fg-muted">
      <span aria-hidden className={`w-0.5 shrink-0 self-stretch rounded-full ${bar}`} />
      <div className="min-w-0 space-y-0.5">{children}</div>
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-line px-1 font-mono text-2xs text-fg-subtle">
      {children}
    </kbd>
  );
}

export function Mono({
  children,
  className = '',
  title,
}: {
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span title={title} className={`font-mono text-xs text-fg-muted ${className}`}>
      {children}
    </span>
  );
}

export function shortSha(sha: string | null | undefined, length = 8): string {
  return sha ? sha.slice(0, length) : '—';
}
