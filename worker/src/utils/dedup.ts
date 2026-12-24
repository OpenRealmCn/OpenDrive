import type { DedupStats, DriverId, FileItem, UploadDriverChoice } from '@shared/types';
import { getDriverById } from '../drivers/router';
import type { Env } from '../env';

export interface DedupCandidateRow {
  id: string;
  size: number;
  sha256: string;
  driver: DriverId;
  storage_key: string | null;
  chunk_size: number;
  chunk_count: number;
  content_ref_id: string | null;
}

export function resolveContentOwnerId(file: {
  id: string;
  content_ref_id?: string | null;
}): string {
  return file.content_ref_id || file.id;
}

export async function countActiveContentReferences(
  db: D1Database,
  ownerId: string,
  excludeFileId?: string
): Promise<number> {
  if (excludeFileId) {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM files
         WHERE COALESCE(content_ref_id, id) = ?
           AND id != ?
           AND deleted_at IS NULL
           AND status IN ('uploading', 'ready')`
      )
      .bind(ownerId, excludeFileId)
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM files
       WHERE COALESCE(content_ref_id, id) = ?
         AND deleted_at IS NULL
         AND status IN ('uploading', 'ready')`
    )
    .bind(ownerId)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function verifyCandidateStorageIntact(
  env: Env,
  candidate: DedupCandidateRow
): Promise<boolean> {
  const ownerId = resolveContentOwnerId(candidate);
  if (candidate.driver === 'r2') {
    if (!env.R2_BUCKET) return false;
    const key = candidate.storage_key || `files/${ownerId}`;
    try {
      const head = await env.R2_BUCKET.head(key);
      return Boolean(head && head.size === candidate.size);
    } catch {
      return false;
    }
  }
  if (candidate.driver === 'telegram') {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total
       FROM file_chunks
       WHERE file_id = ?`
    )
      .bind(ownerId)
      .first<{ cnt: number; total: number }>();
    const cnt = Number(row?.cnt ?? 0);
    const total = Number(row?.total ?? 0);
    if (candidate.size === 0) {
      // Empty Telegram files are stored without chunks
      return cnt === 0;
    }
    return cnt > 0 && cnt === candidate.chunk_count && total === candidate.size;
  }
  return Boolean(candidate.storage_key);
}

export async function tryInstantUpload(
  env: Env,
  input: {
    folderId: string | null;
    name: string;
    size: number;
    mime: string;
    sha256: string;
    requestedDriver: UploadDriverChoice;
  }
): Promise<FileItem | null> {
  const normalizedSha = input.sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedSha) || !Number.isSafeInteger(input.size) || input.size < 0) {
    return null;
  }

  const rows = await env.DB.prepare(
    `SELECT id, size, sha256, driver, storage_key, chunk_size, chunk_count, content_ref_id
     FROM files
     WHERE sha256 = ? AND size = ? AND status = 'ready' AND deleted_at IS NULL
     ORDER BY created_at DESC
     LIMIT 10`
  )
    .bind(normalizedSha, input.size)
    .all<DedupCandidateRow>();

  const candidates = (rows.results ?? []).slice();
  if (candidates.length === 0) return null;

  // Prefer the requested driver when specified, while still allowing cross-driver dedup
  if (input.requestedDriver === 'r2' || input.requestedDriver === 'telegram') {
    candidates.sort((a, b) => {
      const aMatch = a.driver === input.requestedDriver ? 0 : 1;
      const bMatch = b.driver === input.requestedDriver ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  for (const cand of candidates) {
    const intact = await verifyCandidateStorageIntact(env, cand);
    if (!intact) continue;

    const ownerId = resolveContentOwnerId(cand);
    const newId = crypto.randomUUID();
    const now = Date.now();
    const storageKey = cand.storage_key || (cand.driver === 'r2' ? `files/${ownerId}` : null);

    await env.DB.prepare(
      `INSERT INTO files (
         id, folder_id, name, size, mime, sha256, driver, storage_key,
         chunk_size, chunk_count, status, content_ref_id, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)`
    )
      .bind(
        newId,
        input.folderId,
        input.name,
        cand.size,
        input.mime,
        normalizedSha,
        cand.driver,
        storageKey,
        cand.chunk_size,
        cand.chunk_count,
        ownerId,
        now,
        now
      )
      .run();

    return {
      id: newId,
      folderId: input.folderId,
      name: input.name,
      size: cand.size,
      mime: input.mime,
      sha256: normalizedSha,
      driver: cand.driver,
      chunkSize: cand.chunk_size,
      chunkCount: cand.chunk_count,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    };
  }

  return null;
}

export async function deleteFileWithRefCount(
  env: Env,
  fileId: string
): Promise<{
  found: boolean;
  blobDeleted: boolean;
  driver?: DriverId;
}> {
  const existing = await env.DB.prepare(
    `SELECT id, driver, storage_key, content_ref_id
     FROM files
     WHERE id = ? AND deleted_at IS NULL`
  )
    .bind(fileId)
    .first<{
      id: string;
      driver: DriverId;
      storage_key: string | null;
      content_ref_id: string | null;
    }>();

  if (!existing) {
    return { found: false, blobDeleted: false };
  }

  const ownerId = resolveContentOwnerId(existing);
  const now = Date.now();

  // Mark this file row deleted first so concurrent readers/deletes see the updated refcount
  await env.DB.batch([
    env.DB.prepare('DELETE FROM upload_sessions WHERE file_id = ?').bind(fileId),
    env.DB.prepare(
      'UPDATE shares SET revoked_at = ? WHERE file_id = ? AND revoked_at IS NULL'
    ).bind(now, fileId),
    env.DB.prepare(
      `UPDATE files SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?`
    ).bind(now, now, fileId),
  ]);

  const remaining = await countActiveContentReferences(env.DB, ownerId, fileId);
  let blobDeleted = false;

  if (remaining === 0) {
    const chunks = await env.DB.prepare(
      'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ?'
    )
      .bind(ownerId)
      .all<{ remote_id: string; remote_meta: string | null }>();

    try {
      const driver = getDriverById(env, existing.driver);
      await driver.deleteObject({
        storageKey: existing.storage_key || `files/${ownerId}`,
        chunks: (chunks.results ?? []).map((ch) => ({
          remoteId: ch.remote_id,
          remoteMeta: ch.remote_meta ?? undefined,
        })),
      });
      blobDeleted = true;
    } catch (err) {
      console.error('Remote delete failed:', err);
    }

    await env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(ownerId).run();
  }

  return {
    found: true,
    blobDeleted,
    driver: existing.driver,
  };
}

export async function getDedupStats(db: D1Database, enabled: boolean): Promise<DedupStats> {
  const [logicalRow, physicalRow] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_files,
           COALESCE(SUM(size), 0) AS logical_bytes,
           COUNT(DISTINCT COALESCE(content_ref_id, id)) AS unique_contents
         FROM files
         WHERE status = 'ready' AND deleted_at IS NULL`
      )
      .first<{ total_files: number; logical_bytes: number; unique_contents: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(group_size), 0) AS physical_bytes
         FROM (
           SELECT MAX(size) AS group_size
           FROM files
           WHERE status = 'ready' AND deleted_at IS NULL
           GROUP BY COALESCE(content_ref_id, id)
         )`
      )
      .first<{ physical_bytes: number }>(),
  ]);

  const totalFiles = Number(logicalRow?.total_files ?? 0);
  const logicalBytes = Number(logicalRow?.logical_bytes ?? 0);
  const uniqueContents = Number(logicalRow?.unique_contents ?? 0);
  const physicalBytes = Number(physicalRow?.physical_bytes ?? 0);
  const savedBytes = Math.max(0, logicalBytes - physicalBytes);
  const dedupFileCount = Math.max(0, totalFiles - uniqueContents);

  return {
    enabled,
    logicalBytes,
    physicalBytes,
    savedBytes,
    dedupFileCount,
  };
}
