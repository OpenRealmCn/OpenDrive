import { audit } from '../utils/audit';
import {
  DOWNLOAD_SIGN_TTL_SEC,
  TG_SINGLE_REQ_MAX_BYTES,
  type DownloadUrlResponse,
  type DriverId,
  type FileItem,
} from '@shared/types';
import { Hono } from 'hono';
import { signDownloadParams } from '../crypto/hmac';
import { getDriverForFile } from '../drivers/router';
import { buildDownloadPlan } from '../utils/downloadPlan';
import { resolveUniqueFileName } from '../utils/filename';
import { deleteFileWithRefCount } from '../utils/dedup';
import {
  buildSignedCdnUrlForFile,
  isCdnAdapterType,
  preheatSingleEndpoint,
  triggerAutoPurgeOnDelete,
} from '../cdn/preheat';
import { isTruthyEnv, type Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import {
  filterAvailableEndpoints,
  getConfiguredEndpoints,
  getEffectiveR2DownloadMode,
  getMonthlyQuota,
  recordQuotaDelta,
} from '../utils/quota';
import {
  isHighRiskInlineFilename,
  isHighRiskInlineMime,
  jsonError,
  jsonOk,
  sanitizeFilename,
} from '../utils/range';

export const fileRoutes = new Hono<{ Bindings: Env }>();
fileRoutes.use('*', requireAdmin);

interface FileDbRow {
  id: string;
  folder_id: string | null;
  name: string;
  size: number;
  mime: string;
  sha256: string | null;
  driver: DriverId;
  storage_id?: string | null;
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
    `SELECT id, folder_id, name, size, mime, sha256, driver, storage_id, storage_key, chunk_size, chunk_count, status, created_at, updated_at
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

  const finalName =
    nextName !== existing.name || nextFolderId !== existing.folder_id
      ? await resolveUniqueFileName(c.env.DB, nextFolderId, nextName, id)
      : nextName;
  const now = Date.now();
  await c.env.DB.prepare(
    'UPDATE files SET name = ?, folder_id = ?, updated_at = ? WHERE id = ?'
  )
    .bind(finalName, nextFolderId, now, id)
    .run();

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  const updated: FileItem = {
    id: existing.id,
    folderId: nextFolderId,
    name: finalName,
    size: existing.size,
    mime: existing.mime,
    sha256: existing.sha256,
    driver: existing.driver,
    storageId: existing.storage_id ?? null,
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
  const fileMeta = await c.env.DB.prepare(
    `SELECT id, name, size, sha256, created_at, updated_at
     FROM files WHERE id = ? AND deleted_at IS NULL`
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      size: number;
      sha256: string | null;
      created_at: number;
      updated_at: number;
    }>();

  const result = await deleteFileWithRefCount(c.env, id);
  if (!result.found) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  await recordQuotaDelta(c.env.DB, {
    workerRequests: 1,
    r2ClassA: result.driver === 'r2' && result.blobDeleted ? 1 : 0,
  }).catch(() => {});

  if (fileMeta) {
    let waitUntilFn: ((p: Promise<unknown>) => void) | undefined;
    try {
      const ctx = c.executionCtx;
      waitUntilFn = (p) => ctx.waitUntil(p);
    } catch {
      // selfhost
    }
    await triggerAutoPurgeOnDelete(c.env, fileMeta, waitUntilFn);
  }

  await audit(c, 'file.delete', id, { driver: result.driver, blobDeleted: result.blobDeleted });
  return jsonOk(c, { deleted: true, id });
});

export async function issueDownloadUrlForFile(
  env: Env,
  file: {
    id: string;
    name: string;
    size: number;
    mime: string;
    sha256?: string | null;
    driver: DriverId;
    storage_key: string | null;
    created_at?: number | null;
    updated_at?: number | null;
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

  const highRisk =
    isHighRiskInlineFilename(file.name) ||
    isHighRiskInlineMime(file.mime) && Boolean(file.mime);

  const [endpoints, monthly] = await Promise.all([
    getConfiguredEndpoints(env),
    getMonthlyQuota(env.DB),
  ]);
  const available = filterAvailableEndpoints(endpoints, monthly.cdnEgressBytes);
  const chosen =
    (opts.endpointId ? available.find((e) => e.id === opts.endpointId) : undefined) ??
    available[0];

  // Share visitors must never receive a reusable URL that bypasses the Worker: CDN edges
  // serve repeat downloads (and cached hits) without re-checking the share, and R2
  // presigned URLs stay valid until they expire even after the share is revoked, paused
  // or expired. This applies to inline previews too: a preview URL downloads the whole
  // file and previews are not counted against max_downloads. Every share visitor request
  // (attachment or inline) therefore falls back to the Worker-proxied /d/ path, which
  // re-validates the share on every request.
  const isShareVisitor = Boolean(opts.shareToken);

  // If a CDN adapter node (ESA / EdgeOne / cdn-custom) is selected for attachment downloads,
  // issue a cacheable CDN-authenticated URL directly.
  if (!opts.inline && !isShareVisitor && chosen && isCdnAdapterType(chosen.type)) {
    const { signedUrl, expiresAt } = await buildSignedCdnUrlForFile(env, chosen, file);
    await recordQuotaDelta(env.DB, { workerRequests: 1 }).catch(() => {});
    return {
      url: signedUrl,
      expiresAt,
      driver: file.driver,
      mode: 'cdn',
      size: file.size,
      name: file.name,
      mime: file.mime,
      segmentedRecommended: false,
      maxSingleRequestBytes: Number.MAX_SAFE_INTEGER,
      endpointId: chosen.id,
    };
  }

  if (file.driver === 'r2' && !isTruthyEnv(env.LOCAL_STORAGE) && !highRisk && !isShareVisitor) {
    const r2Mode = await getEffectiveR2DownloadMode(env);
    if (r2Mode === 'presigned') {
      const driver = await getDriverForFile(env, file);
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

  // For share visitors, never point the proxied /d/ URL at a CDN adapter domain.
  const proxyEndpoint =
    isShareVisitor && chosen && isCdnAdapterType(chosen.type)
      ? available.find((e) => !isCdnAdapterType(e.type))
      : chosen;

  const baseUrl = (
    proxyEndpoint?.baseUrl ||
    env.DEFAULT_DL_ORIGIN ||
    opts.fallbackOrigin ||
    ''
  ).replace(/\/+$/, '');

  if (!env.DOWNLOAD_SIGN_SECRET) {
    throw new Error("DOWNLOAD_SIGN_SECRET 未配置");
  }

  const epId = proxyEndpoint?.id;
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
    segmentedRecommended: file.driver !== 'r2' && file.driver !== 'local' && file.size > TG_SINGLE_REQ_MAX_BYTES,
    maxSingleRequestBytes:
      file.driver !== 'r2' && file.driver !== 'local' ? TG_SINGLE_REQ_MAX_BYTES : Number.MAX_SAFE_INTEGER,
    endpointId: chosen?.id,
  };
}

fileRoutes.post('/:id/download-url', async (c) => {
  const id = c.req.param('id');
  const file = await c.env.DB.prepare(
    `SELECT id, name, size, mime, sha256, driver, storage_key, created_at, updated_at
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      size: number;
      mime: string;
      sha256: string | null;
      driver: DriverId;
      storage_key: string | null;
      created_at: number;
      updated_at: number;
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

/**
 * POST /api/files/:id/download-plan
 * Returns a concurrent chunk download plan for Service Worker streaming assembly.
 * Never exposes backend tokens (Telegram/GitHub/HF/ModelScope/Feishu).
 */
fileRoutes.post('/:id/download-plan', async (c) => {
  const id = c.req.param('id');
  const file = await c.env.DB.prepare(
    `SELECT id, name, size, mime, sha256, driver, storage_id, storage_key, content_ref_id
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      size: number;
      mime: string;
      sha256: string | null;
      driver: DriverId;
      storage_id: string | null;
      storage_key: string | null;
      content_ref_id: string | null;
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  const body = (await c.req.json().catch(() => null)) as {
    concurrency?: number;
    endpointId?: string;
  } | null;
  const reqUrl = new URL(c.req.url);
  const baseOrigin =
    (c.env.DEFAULT_DL_ORIGIN || '').replace(/\/+$/, '') || reqUrl.origin;

  const plan = await buildDownloadPlan(c.env, file, {
    baseOrigin,
    concurrency: body?.concurrency,
    endpointId: body?.endpointId,
  });

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(c, plan);
});

fileRoutes.post('/:id/preheat', async (c) => {
  const id = c.req.param('id');
  const file = await c.env.DB.prepare(
    `SELECT id, name, size, sha256, created_at, updated_at
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      size: number;
      sha256: string | null;
      created_at: number;
      updated_at: number;
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  const body = (await c.req.json().catch(() => null)) as { endpointId?: string } | null;
  const endpoints = await getConfiguredEndpoints(c.env);
  const targets = body?.endpointId
    ? endpoints.filter((e) => e.id === body.endpointId)
    : endpoints.filter((e) => e.enabled && (e.type === 'esa' || e.type === 'edgeone'));

  if (targets.length === 0) {
    return jsonError(c, 'NO_CDN_ENDPOINT', '没有可用的 ESA 或 EdgeOne 加速节点', 400);
  }

  const results = await Promise.all(
    targets.map((ep) => preheatSingleEndpoint(c.env, ep, file, { trigger: 'manual' }))
  );

  await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
  return jsonOk(c, { results });
});
