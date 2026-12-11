import { spawn, type ChildProcess } from 'node:child_process';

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

export async function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === 'win32') {
    const killed = await new Promise<boolean>((resolveDone) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      const timer = setTimeout(() => {
        killer.kill();
        resolveDone(false);
      }, 2_000);
      killer.once('error', () => {
        clearTimeout(timer);
        resolveDone(false);
      });
      killer.once('close', (code) => {
        clearTimeout(timer);
        resolveDone(code === 0);
      });
    });
    if (!killed && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    return;
  }

  // POSIX: try process group kill first, then direct PID
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }

  await new Promise((r) => setTimeout(r, 1500));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
