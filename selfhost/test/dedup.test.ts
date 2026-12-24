import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalR2Bucket } from '../src/local-r2';
import { SqliteD1Database } from '../src/sqlite-d1';
import { cleanupExpiredUploads } from '../../worker/src/cron/cleanup';
import type { Env } from '../../worker/src/env';
import {
  countActiveContentReferences,
  deleteFileWithRefCount,
  getDedupStats,
  tryInstantUpload,
} from '../../worker/src/utils/dedup';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../worker/migrations');
const tempDirs: string[] = [];

function createTestEnv(): { env: Env; db: SqliteD1Database; storageDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendrive-dedup-test-'));
  tempDirs.push(dir);
  const db = new SqliteD1Database(path.join(dir, 'test.db'));
  db.applyMigrationsFromDir(MIGRATIONS_DIR);
  const storageDir = path.join(dir, 'storage');
  const bucket = new LocalR2Bucket(storageDir);

  const env = {
    DB: db.asD1(),
    R2_BUCKET: bucket.asR2Bucket(),
    APP_ORIGIN: 'http://localhost:8787',
    DEFAULT_DL_ORIGIN: 'http://localhost:8787',
    R2_DOWNLOAD_MODE: 'proxy',
    R2_BUCKET_NAME: 'opendrive',
    R2_SOFT_LIMIT_BYTES: '1000000000',
    R2_HARD_LIMIT_BYTES: '2000000000',
    R2_CLASS_A_LIMIT: '1000000',
    R2_CLASS_B_LIMIT: '1000000',
    WORKER_DAILY_SOFT_LIMIT: '1000000',
    WORKER_DAILY_HARD_LIMIT: '1000000',
    TG_ENABLED: 'false',
    TG_CHANNEL_ID: '',
    LOCAL_STORAGE: 'true',
    ADMIN_PASSWORD_HASH: 'dummy',
    SESSION_SECRET: 'dummy-session-secret',
    DOWNLOAD_SIGN_SECRET: 'dummy-download-secret',
  } as Env;

  return { env, db, storageDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Instant upload deduplication & reference-counted deletion', () => {
  it('dedups matching sha256+size, preserves blob until last reference is deleted, and tracks savings', async () => {
    const { env, db } = createTestEnv();
    try {
      const payload = new TextEncoder().encode('Hello deduplicated OpenDrive content!');
      const sha256 = 'a'.repeat(64);
      const now = Date.now();

      await env.R2_BUCKET.put('files/orig-1', payload);
      await env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'r2', ?, 0, 1, 'ready', ?, ?)`
      )
        .bind('orig-1', null, 'first.txt', payload.byteLength, 'text/plain', sha256, 'files/orig-1', now, now)
        .run();

      // Instant upload second copy
      const copy2 = await tryInstantUpload(env, {
        folderId: null,
        name: 'second.txt',
        size: payload.byteLength,
        mime: 'text/plain',
        sha256,
        requestedDriver: 'auto',
      });
      expect(copy2).not.toBeNull();
      expect(copy2?.id).not.toBe('orig-1');
      expect(copy2?.name).toBe('second.txt');

      // Ref count should be 2, and dedup stats should report 1 saved copy
      expect(await countActiveContentReferences(env.DB, 'orig-1')).toBe(2);
      const stats = await getDedupStats(env.DB, true);
      expect(stats.logicalBytes).toBe(payload.byteLength * 2);
      expect(stats.physicalBytes).toBe(payload.byteLength);
      expect(stats.savedBytes).toBe(payload.byteLength);
      expect(stats.dedupFileCount).toBe(1);

      // Delete original copy -> blob must STILL exist for copy2
      const del1 = await deleteFileWithRefCount(env, 'orig-1');
      expect(del1.found).toBe(true);
      expect(del1.blobDeleted).toBe(false);
      expect(await env.R2_BUCKET.head('files/orig-1')).not.toBeNull();

      // Third instant upload after original was deleted -> still matches copy2 and points to orig-1!
      const copy3 = await tryInstantUpload(env, {
        folderId: null,
        name: 'third.txt',
        size: payload.byteLength,
        mime: 'text/plain',
        sha256,
        requestedDriver: 'auto',
      });
      expect(copy3).not.toBeNull();
      expect(await countActiveContentReferences(env.DB, 'orig-1')).toBe(2);

      // Delete copy2 -> blob still exists for copy3
      const del2 = await deleteFileWithRefCount(env, copy2!.id);
      expect(del2.blobDeleted).toBe(false);
      expect(await env.R2_BUCKET.head('files/orig-1')).not.toBeNull();

      // Delete copy3 (last reference) -> blob MUST be deleted now
      const del3 = await deleteFileWithRefCount(env, copy3!.id);
      expect(del3.blobDeleted).toBe(true);
      expect(await env.R2_BUCKET.head('files/orig-1')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('skips dedup when underlying R2 object is missing', async () => {
    const { env, db } = createTestEnv();
    try {
      const sha256 = 'b'.repeat(64);
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'r2', ?, 0, 1, 'ready', ?, ?)`
      )
        .bind('ghost-1', null, 'ghost.bin', 1234, 'application/octet-stream', sha256, 'files/ghost-1', now, now)
        .run();

      const res = await tryInstantUpload(env, {
        folderId: null,
        name: 'new.bin',
        size: 1234,
        mime: 'application/octet-stream',
        sha256,
        requestedDriver: 'auto',
      });
      expect(res).toBeNull();
    } finally {
      db.close();
    }
  });

  it('cron cleanupExpiredUploads does not delete blobs referenced by another active file', async () => {
    const { env, db } = createTestEnv();
    try {
      const payload = new TextEncoder().encode('Shared blob');
      const now = Date.now();
      await env.R2_BUCKET.put('files/shared-1', payload);

      // Active ready file referencing shared-1
      await env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, content_ref_id, created_at, updated_at)
         VALUES ('ready-1', NULL, 'keep.txt', ?, 'text/plain', ?, 'r2', 'files/shared-1', 0, 1, 'ready', 'shared-1', ?, ?)`
      )
        .bind(payload.byteLength, 'c'.repeat(64), now, now)
        .run();

      // Expired uploading file also pointing to shared-1
      await env.DB.prepare(
        `INSERT INTO files (id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, content_ref_id, created_at, updated_at)
         VALUES ('exp-1', NULL, 'abandoned.txt', ?, 'text/plain', NULL, 'r2', 'files/shared-1', 0, 1, 'uploading', 'shared-1', ?, ?)`
      )
        .bind(payload.byteLength, now - 10000, now - 10000)
        .run();

      await env.DB.prepare(
        `INSERT INTO upload_sessions (id, file_id, driver, remote_upload_id, total_size, chunk_size, chunk_count, uploaded_parts, expires_at, created_at)
         VALUES ('sess-exp-1', 'exp-1', 'r2', NULL, ?, 0, 1, '[]', ?, ?)`
      )
        .bind(payload.byteLength, now - 1000, now - 10000)
        .run();

      const summary = await cleanupExpiredUploads(env, now);
      expect(summary.cleanedFiles).toBe(1);
      // Shared blob must remain intact!
      expect(await env.R2_BUCKET.head('files/shared-1')).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
