import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalR2Bucket } from '../src/local-r2';
import { SqliteD1Database } from '../src/sqlite-d1';

const MIGRATION_SQL = fs.readFileSync(
  path.resolve(__dirname, '../../worker/migrations/0001_init.sql'),
  'utf8'
);

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-selfhost-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteD1Database', () => {
  it('applies migrations idempotently and supports CRUD + batch transactions', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'test.db');

    const db1 = new SqliteD1Database(dbPath, MIGRATION_SQL);
    const d1 = db1.asD1();

    const now = Date.now();
    await d1.batch([
      d1
        .prepare(
          'INSERT INTO folders (id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .bind('f1', null, 'Docs', now, now),
      d1
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
        .bind('site_title', '"MyDrive"', now),
    ]);

    const folder = await d1
      .prepare('SELECT id, name FROM folders WHERE id = ?')
      .bind('f1')
      .first<{ id: string; name: string }>();
    expect(folder).toEqual({ id: 'f1', name: 'Docs' });

    const allSettings = await d1
      .prepare('SELECT key, value FROM settings')
      .all<{ key: string; value: string }>();
    expect(allSettings.results).toHaveLength(1);
    expect(allSettings.results[0]?.key).toBe('site_title');

    // Batch rollback on duplicate primary key
    await expect(
      d1.batch([
        d1
          .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
          .bind('k2', '"v2"', now),
        d1
          .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
          .bind('site_title', '"dup"', now),
      ])
    ).rejects.toThrow();

    const rolledBack = await d1
      .prepare('SELECT key FROM settings WHERE key = ?')
      .bind('k2')
      .first();
    expect(rolledBack).toBeNull();

    db1.close();

    // Re-open and re-apply migration idempotently
    const db2 = new SqliteD1Database(dbPath, MIGRATION_SQL);
    const stillThere = await db2
      .asD1()
      .prepare('SELECT name FROM folders WHERE id = ?')
      .bind('f1')
      .first<{ name: string }>();
    expect(stillThere?.name).toBe('Docs');
    db2.close();
  });
});

describe('LocalR2Bucket', () => {
  it('supports put, head, full get, range get, stream put, and delete', async () => {
    const dir = makeTempDir();
    const bucket = new LocalR2Bucket(path.join(dir, 'storage')).asR2Bucket();

    const payload = new TextEncoder().encode('Hello OpenDrive Self-Hosted Storage!');
    await bucket.put('files/demo-1', payload);

    const head = await bucket.head('files/demo-1');
    expect(head).not.toBeNull();
    expect(head?.size).toBe(payload.byteLength);

    const full = await bucket.get('files/demo-1');
    expect(await full?.text()).toBe('Hello OpenDrive Self-Hosted Storage!');

    const partial = await bucket.get('files/demo-1', { range: { offset: 6, length: 9 } });
    expect(await partial?.text()).toBe('OpenDrive');

    // Stream put
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partA-'));
        controller.enqueue(new TextEncoder().encode('partB'));
        controller.close();
      },
    });
    await bucket.put('files/streamed', stream);
    const streamedObj = await bucket.get('files/streamed');
    expect(await streamedObj?.text()).toBe('partA-partB');

    await bucket.delete('files/demo-1');
    expect(await bucket.head('files/demo-1')).toBeNull();
  });

  it('rejects path traversal keys', async () => {
    const dir = makeTempDir();
    const bucket = new LocalR2Bucket(path.join(dir, 'storage')).asR2Bucket();
    await expect(bucket.put('../escape.txt', 'bad')).rejects.toThrow();
    await expect(bucket.get('../../etc/passwd')).rejects.toThrow();
  });
});

describe('SqliteD1Database.applyMigrationsFromDir', () => {
  it('applies all worker/migrations/*.sql in order and is idempotent on re-run', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'mig.db');
    const migrationsDir = path.resolve(__dirname, '../../worker/migrations');

    const db = new SqliteD1Database(dbPath);
    const applied1 = db.applyMigrationsFromDir(migrationsDir);
    expect(applied1).toContain('0001_init.sql');
    expect(applied1).toContain('0002_dedup.sql');
    expect(applied1.indexOf('0001_init.sql')).toBeLessThan(applied1.indexOf('0002_dedup.sql'));

    // Re-running applies nothing new
    const applied2 = db.applyMigrationsFromDir(migrationsDir);
    expect(applied2).toEqual([]);

    // Verify content_ref_id column exists on files
    const cols = await db.asD1().prepare('PRAGMA table_info(files)').all<{ name: string }>();
    expect(cols.results.some((c) => c.name === 'content_ref_id')).toBe(true);
    db.close();
  });
});
