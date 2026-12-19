import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function writeJsonAtomically(filePath: string, data: unknown): void {
  const content = JSON.stringify(data, null, 2);
  const temporary = filePath + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(temporary, filePath);
        return;
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : '';
        if (process.platform === 'win32' && RETRYABLE_RENAME_CODES.has(code) && attempt < 3) {
          lastError = err;
          // Brief synchronous pause for transient Windows indexer/AV file locks.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  } finally {
    rmSync(temporary, { force: true });
  }
}
