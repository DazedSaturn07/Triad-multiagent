import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, KeyRound, Plus, X } from 'lucide-react';
import {
  MAX_PROVIDER_ACCOUNTS,
  parseApiBaseUrl,
  subscriptionVendor,
  type AccountFlow,
  type CliAccount,
  type ProviderConfig,
  type SubscriptionVendor,
} from '@triad/contracts';
import { Button, Notice } from './ui.js';
import { ipcInvoke } from '../lib/ipc.js';

const VENDORS = [
  { id: 'codex', name: 'ChatGPT', product: 'Codex CLI', mark: 'O', limit: MAX_PROVIDER_ACCOUNTS },
  { id: 'claude', name: 'Claude', product: 'Claude Code', mark: 'C', limit: MAX_PROVIDER_ACCOUNTS },
  {
    id: 'antigravity',
    name: 'Google',
    product: 'Antigravity CLI',
    mark: 'G',
    limit: MAX_PROVIDER_ACCOUNTS,
  },
] as const;

export function AccountConnect({
  providers,
  dirty,
  onReload,
}: {
  providers: ProviderConfig[];
  dirty: boolean;
  onReload: () => Promise<void>;
}) {
  const [flow, setFlow] = useState<AccountFlow | null>(null);
  const [accounts, setAccounts] = useState<CliAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState<SubscriptionVendor | null>(null);
  const [code, setCode] = useState('');
  const [starting, setStarting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const lastFinished = useRef('');
  const mountedRef = useRef(true);
  const onReloadRef = useRef(onReload);
  const lastFocusRefresh = useRef(0);
  useEffect(() => {
    onReloadRef.current = onReload;
  }, [onReload]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
  const flowActive = starting || flow?.phase === 'waiting' || flow?.phase === 'testing';
  const busy =
    starting || installing || changing || flow?.phase === 'waiting' || flow?.phase === 'testing';
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const version = ++request.current;
    const result = await ipcInvoke('accounts.list', {});
    if (request.current !== version) return;
    if (result.ok) setAccounts(result.data);
    else setError(result.error.message);
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
    lastFocusRefresh.current = Date.now();
    const onFocus = () => {
      if (Date.now() - lastFocusRefresh.current < 15_000) return;
      lastFocusRefresh.current = Date.now();
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      request.current += 1;
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    let mounted = true;
    // A previous effect's pending poll must not suppress the new initial check.
    let pollInFlight = false;
    const check = async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const result = await ipcInvoke('accounts.status', {});
        if (!mounted || !result.ok) return;
        setFlow(result.data);
        if (result.data && ['connected', 'failed'].includes(result.data.phase)) {
          const key = [result.data.providerId, result.data.phase, result.data.message].join('|');
          if (lastFinished.current !== key) {
            lastFinished.current = key;
            await Promise.all([onReloadRef.current(), refresh()]);
          }
        }
      } finally {
        pollInFlight = false;
      }
    };
    void check();
    if (!flowActive) {
      return () => {
        mounted = false;
      };
    }
    const timer = window.setInterval(() => void check(), 900);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [flowActive, refresh]);

  const start = async (vendor: SubscriptionVendor, providerId?: string) => {
    setStarting(true);
    setError('');
    setMissing(null);
    setCode('');
    lastFinished.current = '';
    try {
      const result = await ipcInvoke('accounts.start', { vendor, providerId });
      if (result.ok) setFlow(result.data);
      else {
        setError(result.error.message);
        if (result.error.code === 'CLI_NOT_INSTALLED') setMissing(vendor);
      }
    } finally {
      setStarting(false);
    }
  };

  const install = async (vendor: SubscriptionVendor) => {
    setInstalling(true);
    setError('');
    try {
      const result = await ipcInvoke('accounts.install', { vendor });
      if (!mountedRef.current) return;
      if (result.ok) await start(vendor);
      else setError(result.error.message);
    } finally {
      if (mountedRef.current) setInstalling(false);
    }
  };

  const changeAccount = async (account: CliAccount, enabled?: boolean) => {
    setChanging(true);
    setError('');
    try {
      const result =
        enabled === undefined
          ? await ipcInvoke('accounts.remove', { providerId: account.id })
          : await ipcInvoke('accounts.setEnabled', { providerId: account.id, enabled });
      if (result.ok) await Promise.all([onReload(), refresh()]);
      else setError(result.error.message);
    } finally {
      setChanging(false);
    }
  };

  return (
    <section className="space-y-3" aria-label="Subscription accounts">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <KeyRound size={15} /> CLI accounts
      </div>
      <div className="grid gap-3 lg:grid-cols-3">
        {VENDORS.map(({ id, name, product, mark, limit }) => {
          const profiles = accounts.filter((p) => p.vendor === id);
          const savedCount = providers.filter((p) =>
            p.type === 'cli'
              ? subscriptionVendor(p) === id &&
                Boolean(p.adapter || p.codexHome || p.claudeHome || p.antigravityHome)
              : id === 'antigravity' &&
                parseApiBaseUrl(p.baseUrl)?.host === 'generativelanguage.googleapis.com',
          ).length;
          return (
            <div key={id} className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-3">
                <span
                  aria-hidden
                  className="grid size-9 place-items-center rounded-lg border border-line bg-raised text-sm font-semibold"
                >
                  {mark}
                </span>
                <div>
                  <h3 className="font-semibold">{name}</h3>
                  <p className="text-xs text-fg-muted">{product}</p>
                </div>
              </div>
              <p className="mt-3 text-xs text-fg-muted">
                {savedCount} of {limit} saved profiles
              </p>
              <Button
                className="mt-2 w-full"
                disabled={busy || dirty || savedCount >= limit}
                onClick={() => void start(id)}
              >
                <Plus /> Add account
              </Button>
              {loading && <p className="mt-3 text-xs text-fg-muted">Checking CLI sessions…</p>}
              {profiles.length > 0 && (
                <ul className="mt-3 space-y-1.5">
                  {profiles.map((profile) => (
                    <li
                      key={profile.id}
                      className="space-y-1.5 rounded-lg border border-line px-2 py-2 text-xs"
                    >
                      <div className="truncate font-medium" title={profile.name}>
                        {profile.name}
                      </div>
                      <p className="text-fg-muted">
                        {profile.status === 'signed_in'
                          ? 'Signed in'
                          : profile.status === 'signed_out'
                            ? 'Signed out'
                            : 'Sign-in status unavailable'}
                        {profile.shared && ' · Default CLI session'}
                      </p>
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <label className="flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={profile.enabled}
                            disabled={
                              busy || dirty || (!profile.enabled && profile.status === 'signed_out')
                            }
                            aria-label={`Use ${profile.name} in Triad`}
                            onChange={(event) => void changeAccount(profile, event.target.checked)}
                          />
                          Use in Triad
                        </label>
                        <div className="flex flex-wrap gap-1">
                          {profile.status === 'signed_out' && (
                            <Button
                              variant="ghost"
                              className="h-7 px-2 text-xs"
                              disabled={busy || dirty}
                              onClick={() => void start(id, profile.id)}
                            >
                              Sign in
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            className="h-7 px-2 text-xs"
                            disabled={busy || dirty}
                            aria-label={`${profile.shared ? 'Sign out of' : 'Remove'} ${profile.name}`}
                            onClick={() => void changeAccount(profile)}
                          >
                            {profile.shared
                              ? 'Sign out'
                              : profile.status === 'signed_out'
                                ? 'Remove'
                                : 'Sign out & remove'}
                          </Button>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      {dirty && (
        <p className="text-xs text-fg-muted">Save your settings before changing CLI accounts.</p>
      )}
      {(error || missing || installing) && (
        <Notice tone="warn">
          {error && <div role="alert">{error}</div>}
          {installing && (
            <div role="status">Installing the provider CLI. This can take a few minutes.</div>
          )}
          {missing && (
            <div className="mt-2 flex flex-wrap gap-2">
              {isWindows && (
                <Button
                  variant="primary"
                  disabled={busy || dirty}
                  onClick={() => void install(missing)}
                >
                  {installing ? 'Installing…' : 'Install CLI and sign in'}
                </Button>
              )}
              <Button
                variant={isWindows ? 'secondary' : 'primary'}
                disabled={installing}
                onClick={() => {
                  void ipcInvoke('accounts.installHelp', { vendor: missing }).then((res) => {
                    if (!res.ok) setError(res.error.message);
                    else if (!res.data) setError('Could not open the installation guide.');
                  });
                }}
              >
                <ArrowUpRight /> Open installation guide
              </Button>
            </div>
          )}
        </Notice>
      )}
      {flow && (
        <div aria-live="polite" className="space-y-2 rounded-lg border border-line bg-raised p-4">
          <div className="flex items-center gap-2 text-sm">
            {flow.phase === 'connected' && <Check size={15} className="text-ok" />}
            {flow.message}
          </div>
          {flow.phase === 'waiting' && (
            <div className="flex flex-wrap items-end gap-2">
              <Button
                variant="primary"
                disabled={!flow.canOpenBrowser}
                onClick={() => {
                  void ipcInvoke('accounts.openBrowser', {}).then((res) => {
                    if (!res.ok) setError(res.error.message);
                    else if (!res.data) setError('Sign-in page is not ready yet.');
                  });
                }}
              >
                <ArrowUpRight /> Open sign-in page
              </Button>
              {flow.needsCode && (
                <form
                  className="flex items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const entered = code.trim();
                    if (!entered) return;
                    void ipcInvoke('accounts.code', { code: entered }).then((res) => {
                      if (!res.ok) setError(res.error.message);
                      else if (!res.data)
                        setError('Could not submit code. Check that sign-in is waiting for one.');
                      else setCode('');
                    });
                  }}
                >
                  <label className="text-xs text-fg-muted">
                    Provider sign-in code
                    <input
                      type="password"
                      className="field mt-1"
                      value={code}
                      autoComplete="off"
                      onChange={(event) => setCode(event.target.value)}
                    />
                  </label>
                  <Button type="submit" disabled={!code.trim()}>
                    Confirm code
                  </Button>
                </form>
              )}
              <Button
                variant="ghost"
                onClick={() => {
                  void ipcInvoke('accounts.cancel', {}).then((res) => {
                    if (!res.ok) setError(res.error.message);
                  });
                }}
              >
                <X /> Cancel
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
