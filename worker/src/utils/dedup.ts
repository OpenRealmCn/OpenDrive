import type { DedupStats, DriverId, FileItem, UploadDriverChoice } from '@shared/types';
import { defaultStorageIdForDriver, getDriverForFile } from '../drivers/router';
import type { Env } from '../env';
import { resolveUniqueFileName } from './filename';

export interface DedupCandidateRow {
  id: string;
  size: number;
  sha256: string;
  driver: DriverId;
  storage_id: string | null;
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
  if (candidate.driver === 'r2' || candidate.driver === 'local') {
    if (!env.R2_BUCKET) return false;
    const key = candidate.storage_key || `files/${ownerId}`;
    try {
      const head = await env.R2_BUCKET.head(key);
      return Boolean(head && head.size === candidate.size);
    } catch {
      return false;
    }
  }
  // All chunked drivers (telegram, github, huggingface, modelscope, feishu_drive)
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
    return cnt === 0;
  }
  return cnt > 0 && cnt === candidate.chunk_count && total === candidate.size;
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
    storageId?: string;
  }
): Promise<FileItem | null> {
  const normalizedSha = input.sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedSha) || !Number.isSafeInteger(input.size) || input.size < 0) {
    return null;
  }

  const rows = await env.DB.prepare(
    `SELECT id, size, sha256, driver, storage_id, storage_key, chunk_size, chunk_count, content_ref_id
     FROM files
     WHERE sha256 = ? AND size = ? AND status = 'ready' AND deleted_at IS NULL
     ORDER BY created_at DESC
     LIMIT 10`
  )
    .bind(normalizedSha, input.size)
    .all<DedupCandidateRow>();

  const candidates = (rows.results ?? []).slice();
  if (candidates.length === 0) return null;

  // Prefer the requested storageId or driver when specified
  if (input.storageId || (input.requestedDriver && input.requestedDriver !== 'auto')) {
    candidates.sort((a, b) => {
      const aMatch =
        (input.storageId && a.storage_id === input.storageId) ||
        a.driver === input.requestedDriver ||
        a.storage_id === input.requestedDriver
          ? 0
          : 1;
      const bMatch =
        (input.storageId && b.storage_id === input.storageId) ||
        b.driver === input.requestedDriver ||
        b.storage_id === input.requestedDriver
          ? 0
          : 1;
      return aMatch - bMatch;
    });
  }

  for (const cand of candidates) {
    const intact = await verifyCandidateStorageIntact(env, cand);
    if (!intact) continue;

    const ownerId = resolveContentOwnerId(cand);
    const newId = crypto.randomUUID();
    const now = Date.now();
    const storageId = cand.storage_id || defaultStorageIdForDriver(cand.driver);
    const storageKey =
      cand.storage_key || (cand.driver === 'r2' || cand.driver === 'local' ? `files/${ownerId}` : null);
    const uniqueName = await resolveUniqueFileName(env.DB, input.folderId, input.name);

    await env.DB.prepare(
      `INSERT INTO files (
         id, folder_id, name, size, mime, sha256, driver, storage_id, storage_key,
         chunk_size, chunk_count, status, content_ref_id, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)`
    )
      .bind(
        newId,
        input.folderId,
        uniqueName,
        cand.size,
        input.mime,
        normalizedSha,
        cand.driver,
        storageId,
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
      name: uniqueName,
      size: cand.size,
      mime: input.mime,
      sha256: normalizedSha,
      driver: cand.driver,
      storageId,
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
    `SELECT id, driver, storage_id, storage_key, content_ref_id
     FROM files
     WHERE id = ? AND deleted_at IS NULL`
  )
    .bind(fileId)
    .first<{
      id: string;
      driver: DriverId;
      storage_id: string | null;
      storage_key: string | null;
      content_ref_id: string | null;
    }>();

  if (!existing) {
    return { found: false, blobDeleted: false };
  }

  const ownerId = resolveContentOwnerId(existing);
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare('UPDATE files SET status = ?, deleted_at = ?, updated_at = ? WHERE id = ?').bind(
      'deleted',
      now,
      now,
      fileId
    ),
    env.DB.prepare('UPDATE shares SET revoked_at = ? WHERE file_id = ? AND revoked_at IS NULL').bind(
      now,
      fileId
    ),
    env.DB.prepare('DELETE FROM upload_sessions WHERE file_id = ?').bind(fileId),
  ]);

  const remainingRefs = await countActiveContentReferences(env.DB, ownerId, fileId);
  if (remainingRefs > 0) {
    return { found: true, blobDeleted: false, driver: existing.driver };
  }

  const chunks = await env.DB.prepare(
    'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
  )
    .bind(ownerId)
    .all<{ remote_id: string; remote_meta: string | null }>();

  try {
    const driver = await getDriverForFile(env, existing);
    await driver.deleteObject({
      storageKey: existing.storage_key || `files/${ownerId}`,
      chunks: (chunks.results ?? []).map((ch) => ({
        remoteId: ch.remote_id,
        remoteMeta: ch.remote_meta ?? undefined,
      })),
    });
  } catch (err) {
    console.error(`Failed to delete remote object for file ${fileId} (owner ${ownerId}):`, err);
  }

  await env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(ownerId).run();
  return { found: true, blobDeleted: true, driver: existing.driver };
}

export async function getDedupStats(db: D1Database, enabled: boolean): Promise<DedupStats> {
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(size), 0) AS logical_bytes,
         COALESCE(SUM(CASE WHEN content_ref_id IS NULL THEN size ELSE 0 END), 0) AS physical_bytes,
         COALESCE(SUM(CASE WHEN content_ref_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS dedup_count
       FROM files
       WHERE deleted_at IS NULL AND status = 'ready'`
    )
    .first<{
      logical_bytes: number;
      physical_bytes: number;
      dedup_count: number;
    }>();

  const logicalBytes = Number(row?.logical_bytes ?? 0);
  const physicalBytes = Number(row?.physical_bytes ?? 0);
  return {
    enabled,
    logicalBytes,
    physicalBytes,
    savedBytes: Math.max(0, logicalBytes - physicalBytes),
    dedupFileCount: Number(row?.dedup_count ?? 0),
  };
}
