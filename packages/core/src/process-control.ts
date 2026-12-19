import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function windowsTaskkillPath(): string {
  const candidate = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  return existsSync(candidate) ? candidate : 'taskkill';
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolveDone) => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolveDone(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

export async function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === 'win32') {
    const killed = await new Promise<boolean>((resolveDone) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveDone(ok);
      };
      let killer: ChildProcess;
      try {
        killer = spawn(windowsTaskkillPath(), ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        done(false);
        return;
      }
      const timer = setTimeout(() => {
        killer.kill();
        done(false);
      }, 2_000);
      killer.once('error', () => done(false));
      killer.once('close', (code) => done(code === 0));
    });
    if (!killed && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    return;
  }

  // POSIX: try process group kill first, then direct PID
  let usedGroup = true;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    usedGroup = false;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }

  const exited = await waitForExit(child, 1500);
  if (exited) return;

  if (usedGroup) {
    try {
      process.kill(-pid, 0);
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Group already gone; fall through to direct check on child handle.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited
    }
  }
}
