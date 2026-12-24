import type { DriverId } from '@shared/types';
import { getDriverById } from '../drivers/router';
import { countActiveContentReferences, resolveContentOwnerId } from '../utils/dedup';
import type { Env } from '../env';

export interface CleanupSummary {
  expiredSessions: number;
  cleanedFiles: number;
  errors: number;
}

/**
 * Scheduled every 6 hours: abort expired upload_sessions on R2/Telegram
 * and remove orphan file_chunks and unfinished files rows.
 */
export async function cleanupExpiredUploads(
  env: Env,
  nowMs = Date.now()
): Promise<CleanupSummary> {
  const expired = await env.DB.prepare(
    `SELECT id, file_id, driver, remote_upload_id
     FROM upload_sessions
     WHERE expires_at <= ?
     LIMIT 50`
  )
    .bind(nowMs)
    .all<{
      id: string;
      file_id: string;
      driver: DriverId;
      remote_upload_id: string | null;
    }>();

  const rows = expired.results ?? [];
  let cleanedFiles = 0;
  let errors = 0;

  for (const session of rows) {
    try {
      const file = await env.DB.prepare('SELECT id, storage_key, content_ref_id FROM files WHERE id = ?')
        .bind(session.file_id)
        .first<{ id: string; storage_key: string | null; content_ref_id: string | null }>();
      const ownerId = file ? resolveContentOwnerId(file) : session.file_id;
      const otherRefs = await countActiveContentReferences(env.DB, ownerId, session.file_id);

      if (otherRefs === 0) {
        const chunks = await env.DB.prepare(
          'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ?'
        )
          .bind(ownerId)
          .all<{ remote_id: string; remote_meta: string | null }>();

        const driver = getDriverById(env, session.driver);
        await driver.abortUpload({
          storageKey: file?.storage_key || `files/${ownerId}`,
          remoteUploadId: session.remote_upload_id ?? undefined,
          chunks: (chunks.results ?? []).map((ch) => ({
            remoteId: ch.remote_id,
            remoteMeta: ch.remote_meta ?? undefined,
          })),
        });

        await env.DB.batch([
          env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(ownerId),
          env.DB.prepare('DELETE FROM upload_sessions WHERE id = ?').bind(session.id),
          env.DB.prepare(`DELETE FROM files WHERE id = ? AND status = 'uploading'`).bind(
            session.file_id
          ),
        ]);
      } else {
        await env.DB.batch([
          env.DB.prepare('DELETE FROM upload_sessions WHERE id = ?').bind(session.id),
          env.DB.prepare(`DELETE FROM files WHERE id = ? AND status = 'uploading'`).bind(
            session.file_id
          ),
        ]);
      }
      cleanedFiles++;
    } catch (err) {
      errors++;
      console.error(`Failed to clean expired upload session ${session.id}:`, err);
    }
  }

  return {
    expiredSessions: rows.length,
    cleanedFiles,
    errors,
  };
}
