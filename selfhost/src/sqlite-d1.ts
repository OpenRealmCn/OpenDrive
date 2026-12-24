import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return String(value);
}

function makeMeta(
  duration: number,
  changes = 0,
  lastRowId = 0,
  rowsRead = 0
): D1Meta & Record<string, unknown> {
  return {
    duration,
    size_after: 0,
    rows_read: rowsRead,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

class SqliteD1PreparedStatement {
  private boundParams: SQLInputValue[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly query: string
  ) {}

  bind(...values: unknown[]): SqliteD1PreparedStatement {
    const next = new SqliteD1PreparedStatement(this.db, this.query);
    next.boundParams = values.map(normalizeParam);
    return next;
  }

  private execAllSync<T = Record<string, unknown>>(): D1Result<T> {
    const start = performance.now();
    const stmt = this.db.prepare(this.query);
    const trimmed = this.query.trimStart().toUpperCase();
    const isReadLike =
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('PRAGMA') ||
      trimmed.startsWith('WITH') ||
      trimmed.includes('RETURNING');

    if (isReadLike) {
      const rows = stmt.all(...this.boundParams) as T[];
      return {
        results: rows,
        success: true,
        meta: makeMeta(performance.now() - start, 0, 0, rows.length),
      };
    }
    const info = stmt.run(...this.boundParams);
    return {
      results: [] as T[],
      success: true,
      meta: makeMeta(
        performance.now() - start,
        Number(info.changes ?? 0),
        Number(info.lastInsertRowid ?? 0),
        0
      ),
    };
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.query);
    const row = stmt.get(...this.boundParams) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.execAllSync<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.execAllSync<T>();
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.boundParams) as Array<Record<string, unknown>>;
    if (rows.length === 0) return [];
    const keys = Object.keys(rows[0]!);
    const out: unknown[][] = [];
    if (options?.columnNames) {
      out.push(keys);
    }
    for (const row of rows) {
      out.push(keys.map((k) => row[k]));
    }
    return out as T[];
  }

  /** @internal */
  _executeInTransaction<T = Record<string, unknown>>(): D1Result<T> {
    return this.execAllSync<T>();
  }
}

export class SqliteD1Database {
  private readonly db: DatabaseSync;

  constructor(dbPath: string, migrationSql?: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (migrationSql) {
      this.db.exec(migrationSql);
    }
  }

  /**
   * Apply all *.sql files in migrationsDir in lexicographical order, idempotently,
   * tracked by a _migrations table.
   */
  applyMigrationsFromDir(migrationsDir: string): string[] {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );
    `);
    const existingRows = this.db
      .prepare('SELECT name FROM _migrations')
      .all() as Array<{ name: string }>;
    const applied = new Set(existingRows.map((r) => r.name));

    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    const newlyApplied: string[] = [];
    const insertStmt = this.db.prepare(
      'INSERT INTO _migrations (name, applied_at) VALUES (?, ?)'
    );

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(sql);
        insertStmt.run(file, Date.now());
        this.db.exec('COMMIT');
        newlyApplied.push(file);
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw new Error(
          `Failed to apply migration ${file}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return newlyApplied;
  }

  applyMigrationsDir(migrationsDir: string): string[] {
    return this.applyMigrationsFromDir(migrationsDir);
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.db, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    if (statements.length === 0) return [];
    const results: D1Result<T>[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const stmt of statements) {
        const s = stmt as unknown as SqliteD1PreparedStatement;
        results.push(s._executeInTransaction<T>());
      }
      this.db.exec('COMMIT');
      return results;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const start = performance.now();
    this.db.exec(query);
    return {
      count: 1,
      duration: performance.now() - start,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('dump() is not supported in SqliteD1Database');
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }

  close(): void {
    this.db.close();
  }
}
