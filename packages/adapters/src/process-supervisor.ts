import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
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

/**
 * Resolves a CLI executable on PATH (or explicit path) without invoking a shell.
 * On Windows, translates npm `.cmd` shims to `node <entry.js>` so `shell: false` always works.
 */
export function resolveExecutable(binary: string): ResolvedSpawnTarget | null {
  const candidates: string[] = [];
  const winExts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      : [''];

  const hasExt = extname(binary).length > 0;

  if (isAbsolute(binary) || binary.includes('/') || binary.includes('\\')) {
    const abs = resolve(binary);
    if (hasExt) {
      candidates.push(abs);
    } else {
      candidates.push(abs);
      for (const ext of winExts) candidates.push(`${abs}${ext}`);
    }
  } else {
    const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      if (hasExt) {
        candidates.push(join(dir, binary));
      } else {
        // Prefer .exe over .cmd on Windows
        for (const ext of winExts) {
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
 * Safely extracts the target JS script path from standard npm `.cmd` shims.
 * Example line: `"%_prog%"  "%dp0%\node_modules\@google\gemini-cli\dist\index.js" %*`
 */
export function extractNodeEntryFromWindowsCmdShim(cmdPath: string): string | null {
  try {
    const content = readFileSync(cmdPath, 'utf8');
    const dir = dirname(cmdPath);
    const match = /"%dp0%\\([^"]+\.(?:m?js|cjs))"/i.exec(content);
    if (match?.[1]) {
      const target = resolve(dir, match[1]);
      if (existsSync(target)) {
        return target;
      }
    }
  } catch {
    return null;
  }
  return null;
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
    const child = spawn(target.command, [...target.prefixArgs, ...args], {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, ...target.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let remainingBytes = 1024 * 1024;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child);
    }, timeoutMs);

    const collect = (destination: Buffer[], chunk: Buffer) => {
      if (remainingBytes === 0) return;
      const accepted = chunk.subarray(0, remainingBytes);
      destination.push(accepted);
      remainingBytes -= accepted.length;
    };
    child.stdout.on('data', (chunk: Buffer) => collect(out, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(err, chunk));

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
