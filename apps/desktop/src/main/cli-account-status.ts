import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import {
  buildChildEnv,
  runProbeCommand,
  terminateProcessTree,
  type ResolvedSpawnTarget,
} from '@triad/adapters';
import type { CliAccount, SubscriptionVendor } from '@triad/contracts';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

const SIGNED_OUT_PATTERN =
  /\b(?:not logged in|not signed in|failed to load saved credentials)\b|"loggedIn"\s*:\s*false/i;

export function accountEmail(text: string): string | undefined {
  return stripVTControlCharacters(text)
    .match(/[\w.!#$%&'*+/=?^{}|~-]+@[\w.-]+\.[a-z]{2,}/i)?.[0]
    .slice(0, 254);
}

function codexEmail(target: ResolvedSpawnTarget): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(target.command, [...target.prefixArgs, 'app-server'], {
      env: buildChildEnv(target.env),
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    let totalBytes = 0;
    const maxBytes = 1024 * 1024;
    const finish = (email?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      void terminateProcessTree(child).catch(() => undefined);
      resolve(email);
    };
    const timer = setTimeout(() => finish(), 6_000);
    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) finish();
    });
    child.once('error', () => finish());
    child.once('close', () => finish());
    child.stdin.on('error', () => finish());
    lines.on('line', (line) => {
      try {
        const response = JSON.parse(line);
        if (response.id === 2) {
          const email = response.result?.account?.email;
          finish(typeof email === 'string' ? accountEmail(email) : undefined);
        }
      } catch {
        // Only JSON-RPC responses participate in the account check.
      }
    });
    child.stdin.write(
      [
        {
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'triad', version } },
        },
        { method: 'initialized' },
        { id: 2, method: 'account/read', params: { refreshToken: false } },
      ]
        .map((message) => JSON.stringify(message) + '\n')
        .join(''),
    );
  });
}

export async function readCliAccount(
  vendor: SubscriptionVendor,
  target: ResolvedSpawnTarget | null,
): Promise<{ status: CliAccount['status']; name?: string }> {
  if (!target) return { status: 'unknown' };
  const args =
    vendor === 'codex'
      ? ['login', 'status']
      : vendor === 'claude'
        ? ['auth', 'status', '--json']
        : ['login', '--status'];
  const result = await runProbeCommand(target, args, 7_000);
  if (result.timedOut) return { status: 'unknown' };
  const stdoutClean = stripVTControlCharacters(result.stdout);
  const output = stripVTControlCharacters(result.stdout + '\n' + result.stderr);
  if (result.exitCode === 0) {
    if (vendor === 'codex' && /logged in using an api key/i.test(output)) {
      return { status: 'signed_out' };
    }
    if (vendor === 'claude') {
      try {
        const parsed = JSON.parse(stdoutClean) as { loggedIn?: unknown; email?: unknown };
        if (parsed.loggedIn === false) return { status: 'signed_out' };
        if (parsed.loggedIn === true) {
          return {
            status: 'signed_in',
            name:
              typeof parsed.email === 'string'
                ? accountEmail(parsed.email)
                : accountEmail(stdoutClean),
          };
        }
      } catch {
        // Fall through to text checks if CLI output is non-JSON.
      }
    }
    if (SIGNED_OUT_PATTERN.test(output)) {
      return { status: 'signed_out' };
    }
    return {
      status: 'signed_in',
      name:
        vendor === 'codex'
          ? (accountEmail(stdoutClean) ?? (await codexEmail(target)))
          : accountEmail(stdoutClean),
    };
  }
  if (SIGNED_OUT_PATTERN.test(output)) {
    return { status: 'signed_out' };
  }
  return { status: 'unknown' };
}
