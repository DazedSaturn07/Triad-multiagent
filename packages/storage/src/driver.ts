import { backup, DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

/**
 * Thin transactional wrapper around Node's built-in `node:sqlite` (`DatabaseSync` + `backup`).
 * Eliminates native C++ ABI mismatches between system Node (Vitest) and Electron's bundled Node.
 */
export class SqliteConnection {
  readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  pragma(statement: string): unknown {
    if (!/^[a-zA-Z0-9_]+(?:\s*=\s*[a-zA-Z0-9_]+)?$/.test(statement.trim())) {
      throw new Error(`Invalid SQLite PRAGMA statement: ${statement}`);
    }
    const row = this.db.prepare(`PRAGMA ${statement}`).get() as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const values = Object.values(row);
    return values.length === 1 ? values[0] : row;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number } {
    const res = this.db.prepare(sql).run(...params);
    return { changes: Number(res.changes) };
  }

  get<T extends Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T extends Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  transaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0;
    const sp = `triad_sp_${this.txDepth}`;
    if (isOuter) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${sp}`);
    }
    this.txDepth += 1;

    try {
      const result = fn();
      if (isOuter) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      return result;
    } catch (err) {
      if (isOuter) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error if transaction already aborted
        }
      } else {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // Ignore
        }
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  async backupTo(destinationPath: string): Promise<void> {
    await backup(this.db, destinationPath);
  }

  close(): void {
    this.db.close();
  }
}
