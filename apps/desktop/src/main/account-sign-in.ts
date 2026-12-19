import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { shell } from 'electron';
import {
  MAX_PROVIDER_ACCOUNTS,
  parseApiBaseUrl,
  TriadConfigSchema,
  subscriptionVendor,
  type AccountFlow,
  type CliAccount,
  type CliProviderConfig,
  type SubscriptionVendor,
} from '@triad/contracts';
import {
  cliProfileEnvironment,
  resolveExecutable,
  runProbeCommand,
  terminateProcessTree,
} from '@triad/adapters';
import { OrchestratorError, type TriadOrchestrator } from '@triad/core';

import { installProviderCli } from './provider-install.js';
import { accountEmail, readCliAccount } from './cli-account-status.js';

const PROVIDERS = {
  codex: {
    label: 'ChatGPT',
    binary: 'codex',
    args: ['-c', 'forced_login_method="chatgpt"', 'login'],
    logout: ['logout'],
    help: 'https://learn.chatgpt.com/docs/cli',
  },
  claude: {
    label: 'Claude',
    binary: 'claude',
    args: ['auth', 'login'],
    logout: ['auth', 'logout'],
    help: 'https://code.claude.com/docs/en/quickstart',
  },
  antigravity: {
    label: 'Google Antigravity',
    binary: 'agy',
    args: ['login', '--no-browser'],
    logout: ['logout'],
    help: 'https://antigravity.google/download',
  },
} satisfies Record<
  SubscriptionVendor,
  { label: string; binary: string; args: string[]; logout: string[]; help: string }
>;

const LOGIN_HOSTS: Record<SubscriptionVendor, ReadonlySet<string>> = {
  codex: new Set(['auth.openai.com', 'auth0.openai.com', 'chatgpt.com']),
  claude: new Set(['claude.ai', 'console.anthropic.com', 'platform.claude.com']),
  antigravity: new Set(['accounts.google.com']),
};

export function providerLoginUrl(output: string, vendor: SubscriptionVendor): string | null {
  for (const match of stripVTControlCharacters(output).matchAll(/https:\/\/[^\s<>"]+/g)) {
    const cleaned = match[0].replace(/[)'"\],.;:!?]+$/, '');
    try {
      const url = new URL(cleaned);
      if (
        url.protocol !== 'https:' ||
        !LOGIN_HOSTS[vendor].has(url.hostname) ||
        url.port ||
        url.username ||
        url.password ||
        url.hash
      )
        continue;
      if (!/\/(?:oauth2?|authorize|device)(?:\/|$)/i.test(url.pathname)) continue;
      if (vendor === 'antigravity') {
        const prompts = (url.searchParams.get('prompt') ?? '').split(/\s+/).filter(Boolean);
        if (!prompts.includes('select_account') && !prompts.includes('none')) {
          url.searchParams.set('prompt', [...prompts, 'select_account'].join(' '));
        }
      }
      return url.href;
    } catch {
      // A partial URL can arrive on a later chunk.
    }
  }
  return null;
}

interface ActiveLogin {
  child: ChildProcessWithoutNullStreams;
  timer: NodeJS.Timeout;
  url: string | null;
  name?: string;
  createdProfileDir?: string;
}

function isIsolated(profile: CliProviderConfig): boolean {
  return Boolean(profile.codexHome || profile.claudeHome || profile.antigravityHome);
}

const DEFAULT_ANTIGRAVITY: CliProviderConfig = {
  id: 'antigravity',
  type: 'cli',
  adapter: 'antigravity',
  binary: 'agy',
  model: '',
  enabled: false,
};

export class AccountSignIn {
  private flow: AccountFlow | null = null;
  private installing = false;
  private changingAccount = false;
  private active: ActiveLogin | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly orchestrator: TriadOrchestrator,
  ) {}

  status(): AccountFlow | null {
    return this.flow;
  }

  private get busy(): boolean {
    return (
      this.installing ||
      this.changingAccount ||
      this.active !== null ||
      this.flow?.phase === 'testing'
    );
  }

  private findAccount(providerId: string): {
    profile: CliProviderConfig;
    vendor: SubscriptionVendor;
  } {
    const providers = this.orchestrator.getConfig().providers;
    const saved = providers.find(({ id }) => id === providerId);
    const profile = saved ?? (providerId === DEFAULT_ANTIGRAVITY.id ? DEFAULT_ANTIGRAVITY : null);
    const vendor = profile && subscriptionVendor(profile);
    if (
      !profile ||
      profile.type !== 'cli' ||
      !vendor ||
      (profile.adapter ?? profile.id) === 'gemini'
    ) {
      throw new OrchestratorError('PROFILE_NOT_FOUND', 'This CLI account is unavailable.');
    }
    return { profile, vendor };
  }

  async list(): Promise<CliAccount[]> {
    const providers = this.orchestrator.getConfig().providers;
    const profiles = providers.filter((p): p is CliProviderConfig => p.type === 'cli');
    if (
      !providers.some(({ id }) => id === DEFAULT_ANTIGRAVITY.id) &&
      !profiles.some((p) => p.adapter === 'antigravity' && !p.antigravityHome)
    ) {
      profiles.push(DEFAULT_ANTIGRAVITY);
    }
    const rows = await Promise.all(
      profiles.map(async (profile): Promise<CliAccount | null> => {
        const vendor = subscriptionVendor(profile);
        if (!vendor || (profile.adapter ?? profile.id) === 'gemini') return null;
        const { status, name } = await readCliAccount(vendor, this.resolveCli(vendor, profile));
        if (status !== 'signed_in' && !profile.accountName && !isIsolated(profile)) return null;
        return {
          id: profile.id,
          vendor,
          name:
            name ??
            profile.accountName ??
            (profile.label || PROVIDERS[vendor].label + ' CLI session'),
          status,
          enabled: profile.enabled,
          shared: !isIsolated(profile),
        };
      }),
    );
    return rows.filter((row) => row !== null);
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    if (this.busy)
      throw new OrchestratorError('SIGN_IN_BUSY', 'Finish the current account change first.');
    const { profile, vendor } = this.findAccount(id);
    this.changingAccount = true;
    try {
      const target = enabled ? this.resolveCli(vendor, profile) : null;
      if (enabled) {
        const auth = await readCliAccount(vendor, target);
        if (
          auth.status === 'signed_out' ||
          (profile === DEFAULT_ANTIGRAVITY && auth.status !== 'signed_in')
        ) {
          throw new OrchestratorError(
            'SIGN_IN_REQUIRED',
            'Sign in to this CLI account before enabling it.',
          );
        }
      }
      const binary =
        profile === DEFAULT_ANTIGRAVITY && target ? target.displayPath : profile.binary;
      this.saveProfile({ ...profile, binary, enabled });
      if (enabled) await this.orchestrator.probeProvider(id);
      return true;
    } finally {
      this.changingAccount = false;
    }
  }

  async remove(id: string): Promise<boolean> {
    if (this.busy)
      throw new OrchestratorError('SIGN_IN_BUSY', 'Finish the current account change first.');
    const { profile, vendor } = this.findAccount(id);
    this.changingAccount = true;
    try {
      const target = this.resolveCli(vendor, profile);
      if (!target) {
        throw new OrchestratorError(
          'CLI_NOT_INSTALLED',
          'Install the provider CLI to sign out of this account.',
        );
      }
      const result = await runProbeCommand(target, PROVIDERS[vendor].logout, 12_000);
      if (result.timedOut || result.exitCode !== 0) {
        const auth = await readCliAccount(vendor, target);
        if (auth.status !== 'signed_out') {
          throw new OrchestratorError(
            'SIGN_OUT_FAILED',
            'The CLI could not sign out. Check its installation and try again.',
          );
        }
      }
      const config = this.orchestrator.getConfig();
      const providers = isIsolated(profile)
        ? config.providers.filter((p) => p.id !== id)
        : config.providers.map((p) =>
            p.id === id ? { ...profile, enabled: false, accountName: undefined } : p,
          );
      this.orchestrator.updateConfig({ ...config, providers });
      if (isIsolated(profile)) {
        const dir = profile.codexHome ?? profile.claudeHome ?? profile.antigravityHome;
        this.removeManagedProfileDir(dir);
      }
      this.flow = null;
      return true;
    } finally {
      this.changingAccount = false;
    }
  }

  private saveProfile(profile: CliProviderConfig): void {
    const config = this.orchestrator.getConfig();
    const providers = [...config.providers];
    const index = providers.findIndex(({ id }) => id === profile.id);
    if (index >= 0) providers[index] = profile;
    else providers.push(profile);
    this.orchestrator.updateConfig(TriadConfigSchema.parse({ ...config, providers }));
  }

  async installHelp(vendor: SubscriptionVendor): Promise<boolean> {
    await shell.openExternal(PROVIDERS[vendor].help);
    return true;
  }

  async install(vendor: SubscriptionVendor): Promise<boolean> {
    if (this.busy) {
      throw new OrchestratorError(
        'SIGN_IN_BUSY',
        'Finish the current account setup before installing another CLI.',
      );
    }
    this.installing = true;
    try {
      await installProviderCli(vendor, this.dataDir);
      return true;
    } finally {
      this.installing = false;
    }
  }

  start(vendor: SubscriptionVendor, providerId?: string): AccountFlow {
    if (this.busy) {
      throw new OrchestratorError('SIGN_IN_BUSY', 'Finish or cancel the current sign-in first.');
    }
    const { providers } = this.orchestrator.getConfig();
    const catalog = PROVIDERS[vendor];
    const existing = providerId ? this.findAccount(providerId) : null;
    if (existing && existing.vendor !== vendor) {
      throw new OrchestratorError('PROFILE_NOT_FOUND', 'This subscription profile is unavailable.');
    }
    const family = providers.filter(
      (p): p is CliProviderConfig => p.type === 'cli' && subscriptionVendor(p) === vendor,
    );
    const saved = existing?.profile;
    const count =
      family.filter((p) => p.adapter || isIsolated(p)).length +
      (vendor === 'antigravity'
        ? providers.filter(
            (p) =>
              p.type === 'api' &&
              parseApiBaseUrl(p.baseUrl)?.host === 'generativelanguage.googleapis.com',
          ).length
        : 0);
    if (!saved && count >= MAX_PROVIDER_ACCOUNTS) {
      throw new OrchestratorError(
        'PROFILE_LIMIT',
        'This provider already has seven account profiles.',
      );
    }

    let suffix = 1;
    while (providers.some(({ id }) => id === vendor + '-account-' + suffix)) suffix += 1;
    const id = saved?.id ?? vendor + '-account-' + suffix;
    const target = this.resolveCli(
      vendor,
      saved,
      family
        .filter((profile) => (profile.adapter ?? profile.id) !== 'gemini')
        .map(({ binary }) => binary),
    );
    if (!target) {
      throw new OrchestratorError(
        'CLI_NOT_INSTALLED',
        'Install the official ' + catalog.label + ' CLI, then try again.',
      );
    }

    // Keep the configured binary when it resolves as an npm shim. The supervisor
    // launches its Node entry directly, so no shell ever interprets these arguments.
    const profileRoot = join(this.dataDir, 'accounts');
    mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
    const createdProfileDir = saved ? undefined : mkdtempSync(join(profileRoot, id + '-'));
    const savedDir = saved?.codexHome ?? saved?.claudeHome ?? saved?.antigravityHome;
    const profileDir =
      createdProfileDir ?? (savedDir && existsSync(savedDir) ? savedDir : profileRoot);
    const profile: CliProviderConfig = {
      ...saved,
      id,
      type: 'cli',
      adapter: vendor,
      label:
        saved?.label ?? (saved ? catalog.label + ' CLI session' : catalog.label + ' ' + suffix),
      binary: target.displayPath,
      model: saved?.model ?? '',
      enabled: saved === DEFAULT_ANTIGRAVITY ? true : (saved?.enabled ?? true),
      ...(!saved && vendor === 'codex' ? { codexHome: profileDir } : {}),
      ...(!saved && vendor === 'claude' ? { claudeHome: profileDir } : {}),
      ...(!saved && vendor === 'antigravity' ? { antigravityHome: profileDir } : {}),
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      if (profile.codexHome) mkdirSync(profile.codexHome, { recursive: true, mode: 0o700 });
      if (profile.claudeHome) mkdirSync(profile.claudeHome, { recursive: true, mode: 0o700 });
      if (profile.antigravityHome)
        mkdirSync(profile.antigravityHome, { recursive: true, mode: 0o700 });
      if (!saved && vendor === 'codex' && process.platform === 'win32' && profile.codexHome) {
        const path = join(profile.codexHome, 'config.toml');
        if (!existsSync(path))
          writeFileSync(path, '[features]\nprefer_mxc = true\n', { flag: 'wx' });
      }

      child = spawn(target.command, [...target.prefixArgs, ...catalog.args], {
        cwd: profileDir,
        env: { ...process.env, ...target.env, ...cliProfileEnvironment(vendor, profile) },
        windowsHide: true,
        stdio: 'pipe',
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      this.removeManagedProfileDir(createdProfileDir);
      throw err;
    }
    const login: ActiveLogin = {
      child,
      url: null,
      createdProfileDir,
      timer: setTimeout(() => {
        if (this.active !== login) return;
        this.fail(login, 'Sign-in timed out. Start a new sign-in to try again.');
        void terminateProcessTree(child);
      }, 5 * 60_000),
    };
    this.active = login;
    this.flow = {
      phase: 'waiting',
      vendor,
      providerId: id,
      canOpenBrowser: false,
      needsCode: vendor === 'antigravity',
      message:
        'Complete sign-in in your browser. Choose the account you want to use with this profile.',
    };
    let tail = '';
    const consume = (chunk: string) => {
      if (this.active !== login || !this.flow) return;
      tail = (tail + chunk.replace(/\r/g, '\n')).slice(-8192);
      const newlineIdx = tail.lastIndexOf('\n');
      const complete = newlineIdx >= 0 ? tail.slice(0, newlineIdx + 1) : '';
      if (complete) {
        login.url ??= providerLoginUrl(complete, vendor);
        const success = stripVTControlCharacters(complete).match(
          /(?:logged|signed) in as [^\r\n]+/i,
        );
        if (success) login.name ??= accountEmail(success[0]);
      }
      // Also inspect the current partial line for OAuth links when CLIs omit a trailing newline.
      if (!login.url) {
        login.url = providerLoginUrl(tail, vendor);
      }
      this.flow = {
        ...this.flow,
        canOpenBrowser: Boolean(login.url),
        needsCode:
          vendor === 'antigravity' ||
          /(?:paste|enter).{0,35}(?:code|authorization code)/i.test(tail),
      };
    };
    child.stdout.setEncoding('utf8').on('data', consume);
    child.stderr.setEncoding('utf8').on('data', consume);
    child.stdin.on('error', () => undefined);
    child.once('error', () => this.fail(login, 'The sign-in command could not start.'));
    child.once('close', (code) => void this.finish(login, profile, code));
    return this.flow;
  }

  private resolveCli(
    vendor: SubscriptionVendor,
    profile?: CliProviderConfig,
    fallbackBinaries: string[] = [],
  ) {
    const { binary } = PROVIDERS[vendor];
    const local = process.env.LOCALAPPDATA;
    const candidates = [
      profile?.binary,
      ...fallbackBinaries,
      binary,
      join(this.dataDir, 'bin', binary),
      ...(local ? [join(local, 'Microsoft', 'WinGet', 'Links', binary)] : []),
      ...(local && vendor === 'antigravity' ? [join(local, 'agy', 'bin', 'agy.exe')] : []),
      ...(local && vendor === 'codex'
        ? [join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')]
        : []),
      join(homedir(), '.local', 'bin', binary),
    ];
    for (const candidate of candidates) {
      const target = candidate && resolveExecutable(candidate);
      if (target)
        return {
          ...target,
          env: { ...target.env, ...cliProfileEnvironment(vendor, profile ?? {}) },
        };
    }
    return null;
  }

  async openBrowser(): Promise<boolean> {
    if (!this.active?.url) return false;
    await shell.openExternal(this.active.url);
    return true;
  }

  submitCode(code: string): boolean {
    if (!this.active || !this.flow?.needsCode || !this.active.child.stdin.writable) return false;
    this.active.child.stdin.write(code + '\n', 'utf8');
    return true;
  }

  async cancel(): Promise<boolean> {
    if (!this.active) return false;
    const active = this.active;
    this.fail(active, 'Sign-in canceled.');
    await terminateProcessTree(active.child);
    return true;
  }

  private removeManagedProfileDir(dir: string | undefined): void {
    if (!dir) return;
    try {
      const root = resolve(this.dataDir, 'accounts');
      const resolved = resolve(dir);
      const rel = relative(root, resolved);
      if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return;
      rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Best-effort cleanup of isolated profile directory.
    }
  }

  private fail(login: ActiveLogin, message: string): void {
    if (this.active !== login || !this.flow) return;
    clearTimeout(login.timer);
    this.active = null;
    this.removeManagedProfileDir(login.createdProfileDir);
    this.flow = { ...this.flow, phase: 'failed', canOpenBrowser: false, needsCode: false, message };
  }

  private async finish(
    login: ActiveLogin,
    profile: CliProviderConfig,
    code: number | null,
  ): Promise<void> {
    if (this.active !== login || !this.flow) return;
    if (code !== 0) {
      this.fail(
        login,
        this.flow.vendor === 'antigravity'
          ? 'Antigravity did not complete sign-in. Account management requires Antigravity CLI 1.5.28 or later.'
          : 'The provider did not complete sign-in. Check that its CLI is up to date and try again.',
      );
      return;
    }
    clearTimeout(login.timer);
    this.active = null;
    const base = { ...this.flow, canOpenBrowser: false, needsCode: false };
    this.flow = { ...base, phase: 'testing', message: 'Checking the signed-in profile…' };
    try {
      const auth = await readCliAccount(base.vendor, this.resolveCli(base.vendor, profile));
      if (auth.status === 'signed_out') {
        this.removeManagedProfileDir(login.createdProfileDir);
        this.flow = {
          ...base,
          phase: 'failed',
          message: 'The CLI did not save a signed-in account.',
        };
        return;
      }
      this.saveProfile({ ...profile, accountName: auth.name ?? login.name ?? profile.accountName });
      try {
        await this.orchestrator.probeProvider(profile.id);
      } catch {
        // Model availability is checked independently in provider settings.
      }
      this.flow = {
        ...base,
        phase: 'connected',
        message: 'Account connected.',
      };
    } catch {
      this.removeManagedProfileDir(login.createdProfileDir);
      this.flow = {
        ...base,
        phase: 'failed',
        message: 'Sign-in finished but Triad could not save this profile.',
      };
    }
  }
}
