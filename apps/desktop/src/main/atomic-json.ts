import { randomUUID } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export function writeJsonAtomically(filePath: string, data: unknown): void {
  const content = JSON.stringify(data, null, 2);
  const temporary = filePath + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}
