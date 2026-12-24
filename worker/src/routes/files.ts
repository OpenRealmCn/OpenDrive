import { audit } from '../utils/audit';
import {
  DOWNLOAD_SIGN_TTL_SEC,
  TG_SINGLE_REQ_MAX_BYTES,
  type DownloadUrlResponse,
  type FileItem,
} from '@shared/types';
import { Hono } from 'hono';
import { signDownloadParams } from '../crypto/hmac';
import { getDriverById } from '../drivers/router';
import { isTruthyEnv, type Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import {
  filterAvailableEndpoints,
  getConfiguredEndpoints,
  getEffectiveR2DownloadMode,
  getMonthlyQuota,
  recordQuotaDelta,
} from '../utils/quota';
import { jsonError, jsonOk, sanitizeFilename } from '../utils/range';

export const fileRoutes = new Hono<{ Bindings: Env }>();
fileRoutes.use('*', requireAdmin);

interface FileDbRow {
  id: string;
  folder_id: string | null;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
  driver: 'r2' | 'telegram' | 'b2';
  storage_key: string | null;
  chunk_size: number;
  chunk_count: number;
  status: 'uploading' | 'ready' | 'deleted';
  created_at: number;
  updated_at: number;
}

fileRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, folder_id, name, size, mime, sha256, driver, storage_key, chunk_size, chunk_count, status, created_at, updated_at
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(id)
    .first<FileDbRow>();

  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  const body = (await c.req.json().catch(() => null)) as {
    name?: string;
    folderId?: string | null;
  } | null;

  const nextName =
    typeof body?.name === 'string' && body.name.trim() !== ''
      ? sanitizeFilename(body.name.trim())
      : existing.name;

  let nextFolderId = existing.folder_id;
  if (body && 'folderId' in body) {
    nextFolderId =
      typeof body.folderId === 'string' && body.folderId.trim() !== ''
        ? body.folderId.trim()
        : null;
    if (nextFolderId) {
      const folder = await c.env.DB.prepare(
        'SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL'
      )
        .bind(nextFolderId)
        .first();
      if (!folder) {
        return jsonError(c, 'NOT_FOUND', '目标目录不存在', 404);
      }
    }
  }

  const now = Date.now();
  await c.env.DB.prepare(
    'UPDATE files SET name = ?, folder_id = ?, updated_at = ? WHERE id = ?'
  )
    .bind(nextName, nextFolderId, now, id)
    .run();

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  const updated: FileItem = {
    id: existing.id,
    folderId: nextFolderId,
    name: nextName,
    size: existing.size,
    mime: existing.mime,
    sha256: existing.sha256,
    driver: existing.driver,
    chunkSize: existing.chunk_size,
    chunkCount: existing.chunk_count,
    status: existing.status,
    createdAt: existing.created_at,
    updatedAt: now,
  };
  return jsonOk(c, updated);
});

fileRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, driver, storage_key FROM files WHERE id = ? AND deleted_at IS NULL`
  )
    .bind(id)
    .first<{ id: string; driver: 'r2' | 'telegram' | 'b2'; storage_key: string | null }>();

  if (!existing) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  const chunks = await c.env.DB.prepare(
    'SELECT remote_id, remote_meta FROM file_chunks WHERE file_id = ?'
  )
    .bind(id)
    .all<{ remote_id: string; remote_meta: string | null }>();

  try {
    const driver = getDriverById(c.env, existing.driver);
    await driver.deleteObject({
      storageKey: existing.storage_key || `files/${id}`,
      chunks: (chunks.results ?? []).map((ch) => ({
        remoteId: ch.remote_id,
        remoteMeta: ch.remote_meta ?? undefined,
      })),
    });
  } catch (err) {
    console.error('Remote delete failed:', err);
  }

  const now = Date.now();
  await c.env.DB.prepare('DELETE FROM file_chunks WHERE file_id = ?').bind(id).run();
  await c.env.DB.prepare('DELETE FROM upload_sessions WHERE file_id = ?').bind(id).run();
  await c.env.DB.prepare(
    'UPDATE shares SET revoked_at = ? WHERE file_id = ? AND revoked_at IS NULL'
  )
    .bind(now, id)
    .run();
  await c.env.DB.prepare(
    `UPDATE files SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?`
  )
    .bind(now, now, id)
    .run();

  await recordQuotaDelta(c.env.DB, {
    workerRequests: 1,
    r2ClassA: existing.driver === 'r2' ? 1 : 0,
  }).catch(() => {});

  await audit(c, 'file.delete', id, { driver: existing.driver });
  return jsonOk(c, { deleted: true, id });
});

export async function issueDownloadUrlForFile(
  env: Env,
  file: {
    id: string;
    name: string;
    size: number;
    mime: string;
    driver: 'r2' | 'telegram' | 'b2';
    storage_key: string | null;
  },
  opts: {
    endpointId?: string;
    inline?: boolean;
    shareToken?: string;
    fallbackOrigin?: string;
  }
): Promise<DownloadUrlResponse> {
  const disp = opts.inline ? 'inline' : 'attach';
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + DOWNLOAD_SIGN_TTL_SEC;

  if (file.driver === 'r2' && !isTruthyEnv(env.LOCAL_STORAGE)) {
    const r2Mode = await getEffectiveR2DownloadMode(env);
    if (r2Mode === 'presigned') {
      const driver = getDriverById(env, 'r2');
      if (driver.getPresignedDownloadUrl) {
        const url = await driver.getPresignedDownloadUrl({
          storageKey: file.storage_key || `files/${file.id}`,
          fileName: file.name,
          mime: file.mime,
          expiresInSec: DOWNLOAD_SIGN_TTL_SEC,
          inline: opts.inline,
        });
        await recordQuotaDelta(env.DB, { workerRequests: 1, r2ClassB: 1 }).catch(() => {});
        return {
          url,
          expiresAt: exp * 1000,
          driver: 'r2',
          mode: 'presigned',
          size: file.size,
          name: file.name,
          mime: file.mime,
          segmentedRecommended: false,
          maxSingleRequestBytes: Number.MAX_SAFE_INTEGER,
        };
      }
    }
  }

  // Proxy download mode (Telegram always, or R2 when R2_DOWNLOAD_MODE=proxy)
  const [endpoints, monthly] = await Promise.all([
    getConfiguredEndpoints(env),
    getMonthlyQuota(env.DB),
  ]);
  const available = filterAvailableEndpoints(endpoints, monthly.cdnEgressBytes);
  const chosen =
    (opts.endpointId ? available.find((e) => e.id === opts.endpointId) : undefined) ??
    available[0];

  const baseUrl = (
    chosen?.baseUrl ||
    env.DEFAULT_DL_ORIGIN ||
    opts.fallbackOrigin ||
    ''
  ).replace(/\/+$/, '');

  if (!env.DOWNLOAD_SIGN_SECRET) {
    throw new Error("DOWNLOAD_SIGN_SECRET 未配置");
  }

  const epId = chosen?.id;
  const sig = await signDownloadParams(env.DOWNLOAD_SIGN_SECRET, {
    fileId: file.id,
    exp,
    disp,
    share: opts.shareToken,
    ep: epId,
  });

  const qs = new URLSearchParams({
    exp: String(exp),
    disp,
    sig,
  });
  if (opts.shareToken) {
    qs.set('share', opts.shareToken);
  }
  if (epId) {
    qs.set('ep', epId);
  }
  const url = `${baseUrl}/d/${encodeURIComponent(file.id)}?${qs.toString()}`;

  await recordQuotaDelta(env.DB, { workerRequests: 1 }).catch(() => {});

  return {
    url,
    expiresAt: exp * 1000,
    driver: file.driver,
    mode: 'proxy',
    size: file.size,
    name: file.name,
    mime: file.mime,
    segmentedRecommended: file.driver === 'telegram' && file.size > TG_SINGLE_REQ_MAX_BYTES,
    maxSingleRequestBytes:
      file.driver === 'telegram' ? TG_SINGLE_REQ_MAX_BYTES : Number.MAX_SAFE_INTEGER,
    endpointId: chosen?.id,
  };
}

fileRoutes.post('/:id/download-url', async (c) => {
  const id = c.req.param('id');
  const file = await c.env.DB.prepare(
    `SELECT id, name, size, mime, driver, storage_key
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      size: number;
      mime: string;
      driver: 'r2' | 'telegram' | 'b2';
      storage_key: string | null;
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  const body = (await c.req.json().catch(() => null)) as {
    endpointId?: string;
    inline?: boolean;
  } | null;

  const fallbackOrigin = new URL(c.req.url).origin;
  const result = await issueDownloadUrlForFile(c.env, file, {
    endpointId: body?.endpointId,
    inline: Boolean(body?.inline),
    fallbackOrigin,
  });
  return jsonOk(c, result);
});
