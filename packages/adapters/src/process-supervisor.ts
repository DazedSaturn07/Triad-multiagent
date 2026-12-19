import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { terminateProcessTree } from '@triad/core';
export { isProcessAlive, terminateProcessTree } from '@triad/core';

export interface ResolvedSpawnTarget {
  readonly displayPath: string;
  readonly command: string;
  readonly prefixArgs: string[];
  readonly env?: NodeJS.ProcessEnv;
}

export const nodeRuntimeEnv: NodeJS.ProcessEnv = process.versions.electron
  ? { ELECTRON_RUN_AS_NODE: '1' }
  : {};

const ALLOWED_BASE_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SHELL',
  'USER',
  'USERNAME',
  'LOGNAME',
  'NUMBER_OF_PROCESSORS',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME',
]);

const ALLOWED_WIN_EXTS = new Set(['.exe', '.cmd', '.bat']);

/**
 * Constructs a minimal allowlisted environment for child CLI processes so unrelated
 * host secrets (other providers' tokens, cloud creds, GITHUB_TOKEN, etc.) are not leaked.
 * Passing `undefined` in `overrides` explicitly removes that key.
 */
export function buildChildEnv(
  overrides: NodeJS.ProcessEnv = {},
  extraAllowedKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const allowedUpper = new Set(ALLOWED_BASE_ENV_KEYS);
  for (const key of extraAllowedKeys) allowedUpper.add(key.toUpperCase());

  const envMap = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && allowedUpper.has(key.toUpperCase())) {
      envMap.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      envMap.delete(key);
      if (process.platform === 'win32') {
        const targetUpper = key.toUpperCase();
        for (const existing of [...envMap.keys()]) {
          if (existing.toUpperCase() === targetUpper) envMap.delete(existing);
        }
      }
    } else {
      envMap.set(key, value);
    }
  }
  return Object.fromEntries(envMap);
}

function realpathNative(p: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
}

/**
 * Resolves a CLI executable on PATH (or explicit path) without invoking a shell.
 * On Windows, translates npm `.cmd` shims to `node <entry.js>` so `shell: false` always works.
 */
export function resolveExecutable(binary: string): ResolvedSpawnTarget | null {
  const candidates: string[] = [];
  const winExts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT')
          .split(';')
          .map((e) => e.trim().toLowerCase())
          .filter((e) => ALLOWED_WIN_EXTS.has(e))
      : [''];
  const effectiveWinExts =
    process.platform === 'win32' && winExts.length === 0 ? ['.exe', '.cmd', '.bat'] : winExts;

  const hasExt = extname(binary).length > 0;

  if (isAbsolute(binary) || binary.includes('/') || binary.includes('\\')) {
    const abs = resolve(binary);
    if (hasExt) {
      candidates.push(abs);
    } else {
      candidates.push(abs);
      for (const ext of effectiveWinExts) candidates.push(`${abs}${ext}`);
    }
  } else {
    const pathDirs = (process.env.PATH ?? '')
      .split(delimiter)
      .filter((dir) => Boolean(dir) && dir !== '.' && isAbsolute(dir));
    for (const dir of pathDirs) {
      if (hasExt) {
        candidates.push(join(dir, binary));
      } else {
        // Prefer .exe over .cmd on Windows
        for (const ext of effectiveWinExts) {
          candidates.push(join(dir, `${binary}${ext}`));
        }
        candidates.push(join(dir, binary));
      }
    }
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      if (process.platform !== 'win32') {
        accessSync(candidate, constants.X_OK);
      } else if (hasExt || extname(candidate)) {
        const ext = extname(candidate).toLowerCase();
        if (ext && !ALLOWED_WIN_EXTS.has(ext)) continue;
      }
    } catch {
      continue;
    }

    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(candidate)) {
      const nodeScript = extractNodeEntryFromWindowsCmdShim(candidate);
      if (nodeScript) {
        return {
          displayPath: candidate,
          command: process.execPath,
          prefixArgs: [nodeScript],
          env: nodeRuntimeEnv,
        };
      }
      // Fallback: PowerShell/cmd shim without a recognizable node JS target cannot be safely run without shell
      continue;
    }

    return {
      displayPath: candidate,
      command: candidate,
      prefixArgs: [],
    };
  }

  return null;
}

/**
 * Safely extracts the target JS script path from standard npm `.cmd` shims,
 * verifying the resolved target stays inside the shim's directory and is a regular file.
 * Example line: `"%_prog%"  "%dp0%\node_modules\@google\gemini-cli\dist\index.js" %*`
 */
export function extractNodeEntryFromWindowsCmdShim(cmdPath: string): string | null {
  try {
    const content = readFileSync(cmdPath, 'utf8');
    const dir = dirname(cmdPath);
    const match = /"%dp0%\\([^"]+\.(?:m?js|cjs))"/i.exec(content);
    if (!match?.[1]) return null;
    if (match[1].split(/[\\/]/).includes('..')) return null;
    const target = resolve(dir, match[1]);
    if (!existsSync(target) || !statSync(target).isFile()) return null;
    const realDir = realpathNative(dir);
    const realTarget = realpathNative(target);
    const rel = relative(realDir, realTarget);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

export interface ProbeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
}

export function runProbeCommand(
  target: ResolvedSpawnTarget,
  args: readonly string[],
  timeoutMs = 10_000,
): Promise<ProbeCommandResult> {
  return new Promise((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawn(target.command, [...target.prefixArgs, ...args], {
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: buildChildEnv(target.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolvePromise({
        stdout: '',
        stderr: e instanceof Error ? e.message : String(e),
        exitCode: 127,
        timedOut: false,
      });
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outRemaining = 1024 * 1024;
    let errRemaining = 256 * 1024;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outRemaining === 0) return;
      const accepted = chunk.subarray(0, outRemaining);
      out.push(accepted);
      outRemaining -= accepted.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errRemaining === 0) return;
      const accepted = chunk.subarray(0, errRemaining);
      err.push(accepted);
      errRemaining -= accepted.length;
    });

    child.on('error', (e) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolvePromise({
          stdout: '',
          stderr: e.message,
          exitCode: 127,
          timedOut: false,
        });
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolvePromise({
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          exitCode: code ?? 1,
          timedOut,
        });
      }
    });
  });
}

export interface ActiveChildEntry {
  readonly child: ChildProcess;
  cancel: () => Promise<void>;
}
