import {
  PUBLIC_SHARE_CACHE_MAX_BYTES,
  TG_SINGLE_REQ_MAX_BYTES,
  type DownloadEndpoint,
  type DriverId,
} from '@shared/types';
import { Hono } from 'hono';
import { verifyDownloadParams, type DownloadDisposition } from '../crypto/hmac';
import { getDriverForFile, getDriverForInstanceId } from '../drivers/router';
import { resolveContentOwnerId } from '../utils/dedup';
import { verifyChunkTicket } from '../utils/downloadPlan';
import type { Env } from '../env';
import { parseIntEnv } from '../env';
import { getClientIp } from '../middleware/auth';
import { isFolderWithinShareRoot } from './shares';
import { downloadConcurrency, downloadRateLimit } from '../middleware/rateLimit';
import {
  getConfiguredEndpoints,
  getMonthlyQuota,
  getSetting,
  recordQuotaDelta,
} from '../utils/quota';
import {
  buildContentDisposition,
  jsonError,
  parseRangeHeader,
  redactSensitiveError,
  resolveSafeDownloadMime,
  type ByteRange,
} from '../utils/range';

export const downloadRoutes = new Hono<{ Bindings: Env }>();

function wrapStreamWithRelease(
  source: ReadableStream<Uint8Array>,
  onDone: () => void
): ReadableStream<Uint8Array> {
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      onDone();
    }
  };
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          releaseOnce();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        releaseOnce();
        controller.error(err);
      }
    },
    async cancel(reason) {
      releaseOnce();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export function isCdnEndpointRequest(
  endpoints: DownloadEndpoint[],
  epParam: string | undefined,
  reqUrl: string
): boolean {
  if (epParam) {
    const matched = endpoints.find((ep) => ep.id === epParam);
    return Boolean(matched && (matched.isCdn || matched.monthlyQuotaBytes !== null));
  }
  let reqHost = "";
  try {
    reqHost = new URL(reqUrl).host.toLowerCase();
  } catch {
    return false;
  }
  return endpoints.some((ep) => {
    if (!ep.isCdn && ep.monthlyQuotaBytes === null) return false;
    try {
      return new URL(ep.baseUrl).host.toLowerCase() === reqHost;
    } catch {
      return false;
    }
  });
}


/**
 * GET /d/chunk/:ticket/:index
 * Serves a single segment/chunk for Service Worker concurrent download assembly.
 * Supports intra-segment Range header for resume.
 */
downloadRoutes.get('/chunk/:ticket/:index', async (c) => {
  const ticketRaw = c.req.param('ticket');
  const idx = Number(c.req.param('index'));
  if (!Number.isInteger(idx) || idx < 0) {
    return jsonError(c, 'INVALID_CHUNK_INDEX', '无效的分片索引', 400);
  }

  const ticket = await verifyChunkTicket(c.env, ticketRaw);
  if (!ticket) {
    return jsonError(c, 'EXPIRED_TICKET', '分片下载凭证无效或已过期', 403);
  }

  const file = await c.env.DB.prepare(
    `SELECT id, name, size, mime, driver, storage_id, storage_key, content_ref_id
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(ticket.fid)
    .first<{
      id: string;
      name: string;
      size: number;
      mime: string;
      driver: DriverId;
      storage_id: string | null;
      storage_key: string | null;
      content_ref_id: string | null;
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  if (file.size === 0) {
    return new Response(new Uint8Array(0), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '0',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  const ownerId = resolveContentOwnerId(file);
  const driver = await getDriverForInstanceId(c.env, ticket.sid);

  let segStart = 0;
  let segEnd = file.size - 1;
  let chunks: Array<{ chunkIndex: number; size: number; remoteId: string; remoteMeta?: string }> = [];

  if (driver.capabilities.chunked) {
    const rows = await c.env.DB.prepare(
      'SELECT chunk_index, size, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
    )
      .bind(ownerId)
      .all<{ chunk_index: number; size: number; remote_id: string; remote_meta: string | null }>();
    const allChunks = (rows.results ?? []).map((r) => ({
      chunkIndex: r.chunk_index,
      size: r.size,
      remoteId: r.remote_id,
      remoteMeta: r.remote_meta ?? undefined,
    }));
    let offset = 0;
    let found = false;
    for (const ch of allChunks) {
      if (ch.chunkIndex === idx) {
        segStart = offset;
        segEnd = offset + ch.size - 1;
        found = true;
        break;
      }
      offset += ch.size;
    }
    if (!found) {
      return jsonError(c, 'CHUNK_NOT_FOUND', '分片不存在', 404);
    }
    chunks = allChunks;
  } else {
    const qStart = Number(c.req.query('start'));
    const qEnd = Number(c.req.query('end'));
    if (Number.isInteger(qStart) && Number.isInteger(qEnd) && qStart >= 0 && qEnd >= qStart && qEnd < file.size) {
      segStart = qStart;
      segEnd = qEnd;
    } else {
      const segSize = 16 * 1024 * 1024;
      segStart = idx * segSize;
      segEnd = Math.min(file.size - 1, segStart + segSize - 1);
      if (segStart >= file.size) {
        return jsonError(c, 'CHUNK_NOT_FOUND', '分片范围越界', 404);
      }
    }
  }

  const segLen = segEnd - segStart + 1;
  const intraRangeHeader = c.req.header('Range');
  let reqStart = segStart;
  let reqEnd = segEnd;
  let isSubRange = false;

  if (intraRangeHeader) {
    const parsed = parseRangeHeader(intraRangeHeader, segLen);
    if (parsed.kind === 'invalid') {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${segLen}` },
      });
    }
    if (parsed.kind === 'valid') {
      reqStart = segStart + parsed.range.start;
      reqEnd = segStart + parsed.range.end;
      isSubRange = true;
    }
  }

  const { stream, actualRange } = await driver.openDownloadStream({
    file: {
      id: ownerId,
      size: file.size,
      mime: file.mime,
      storageKey: file.storage_key || `files/${ownerId}`,
    },
    chunks,
    range: { start: reqStart, end: reqEnd },
    maxChunks: 1,
  });

  const outLen = actualRange.end - actualRange.start + 1;
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(outLen),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });

  if (isSubRange) {
    const localStart = actualRange.start - segStart;
    const localEnd = actualRange.end - segStart;
    headers.set('Content-Range', `bytes ${localStart}-${localEnd}/${segLen}`);
  }

  await recordQuotaDelta(c.env.DB, {
    workerRequests: 1,
    r2ClassB: driver.type === 'r2' ? 1 : 0,
  }).catch(() => {});

  return new Response(stream, {
    status: isSubRange ? 206 : 200,
    headers,
  });
});

downloadRoutes.on(['GET', 'HEAD'], '/:fileId', downloadRateLimit, async (c) => {
  const fileId = c.req.param('fileId');
  const expStr = c.req.query('exp') || '';
  const dispRaw = c.req.query('disp') || 'attach';
  const shareToken = c.req.query('share') || undefined;
  const epParam = c.req.query('ep') || undefined;
  const sig = c.req.query('sig') || '';

  const exp = Number(expStr);
  const disp: DownloadDisposition = dispRaw === 'inline' ? 'inline' : 'attach';

  if (!c.env.DOWNLOAD_SIGN_SECRET) {
    return jsonError(c, 'SERVER_MISCONFIGURED', '服务端未配置下载签名密钥', 500);
  }

  const sigValid = await verifyDownloadParams(c.env.DOWNLOAD_SIGN_SECRET, {
    fileId,
    exp,
    disp,
    share: shareToken,
    ep: epParam,
    sig,
  });
  if (!sigValid) {
    return jsonError(c, 'INVALID_SIGNATURE', '下载链接无效或已过期，请重新获取', 403);
  }

  const file = await c.env.DB.prepare(
    `SELECT id, folder_id, name, size, mime, driver, storage_id, storage_key, content_ref_id
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(fileId)
    .first<{
      id: string;
      folder_id: string | null;
      name: string;
      size: number;
      mime: string;
      driver: DriverId;
      storage_id: string | null;
      storage_key: string | null;
      content_ref_id: string | null;
    }>();

  if (!file) {
    return jsonError(c, 'NOT_FOUND', '文件不存在', 404);
  }

  // Validate share state if this is a shared download
  let isPublicUnprotectedShare = false;
  if (shareToken) {
    const share = await c.env.DB.prepare(
      `SELECT token, file_id, folder_id, target_type, password_hash, expires_at, revoked_at
       FROM shares WHERE token = ?`
    )
      .bind(shareToken)
      .first<{
        token: string;
        file_id: string | null;
        folder_id: string | null;
        target_type: string | null;
        password_hash: string | null;
        expires_at: number | null;
        revoked_at: number | null;
      }>();

    let targetMatches = false;
    if (share) {
      if (share.target_type === 'folder') {
        // Folder share: the file must live inside the shared folder tree
        targetMatches =
          Boolean(share.folder_id && file.folder_id) &&
          (await isFolderWithinShareRoot(c.env.DB, share.folder_id!, file.folder_id!));
      } else {
        targetMatches = share.file_id === file.id;
      }
    }
    if (
      !share ||
      !targetMatches ||
      share.revoked_at !== null ||
      (share.expires_at !== null && share.expires_at <= Date.now())
    ) {
      return jsonError(c, 'SHARE_INVALID', '该分享已失效或被撤销', 403);
    }

    // SPEC §5.3: When R2 Class B monthly hits hard limit (8,000,000), pause public share downloads
    if (file.driver === 'r2') {
      const monthly = await getMonthlyQuota(c.env.DB);
      const classBLimit = parseIntEnv(c.env.R2_CLASS_B_LIMIT, 8_000_000);
      if (monthly.r2ClassB >= classBLimit) {
        return jsonError(
          c,
          'R2_CLASS_B_EXCEEDED',
          '本月 R2 读取额度已接近免费上限，公开分享下载已临时暂停',
          503
        );
      }
    }

    isPublicUnprotectedShare = share.password_hash === null;
  }

  const rangeHeader = c.req.header('Range');
  const rangeRes = parseRangeHeader(rangeHeader, file.size);
  if (rangeRes.kind === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${file.size}`,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  const requestedRange: ByteRange =
    rangeRes.kind === 'valid'
      ? rangeRes.range
      : { start: 0, end: Math.max(0, file.size - 1) };

  const publicCacheEnabled = isPublicUnprotectedShare
    ? await getSetting<boolean>(c.env.DB, 'public_share_cache_enabled', false)
    : false;
  const cacheControl =
    publicCacheEnabled && isPublicUnprotectedShare && file.size <= PUBLIC_SHARE_CACHE_MAX_BYTES
      ? 'public, max-age=3600'
      : 'private, no-store';

  const effectiveMime = resolveSafeDownloadMime(file.name, file.mime);
  const baseHeaders = new Headers({
    'Content-Type': effectiveMime,
    'Content-Disposition': buildContentDisposition(file.name, disp, effectiveMime),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': cacheControl,
  });

  // 0-byte files have no stored object/chunks to stream: return an empty 200 body directly
  if (file.size === 0 && c.req.method !== 'HEAD') {
    baseHeaders.set('Content-Length', '0');
    await recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
    return new Response(new Uint8Array(0), { status: 200, headers: baseHeaders });
  }

  // HEAD request: return metadata headers without opening upstream stream, still count worker_requests
  if (c.req.method === 'HEAD') {
    const headQuotaTask = recordQuotaDelta(c.env.DB, { workerRequests: 1 }).catch(() => {});
    try {
      c.executionCtx.waitUntil(headQuotaTask);
    } catch {
      await headQuotaTask;
    }
    const length = file.size === 0 ? 0 : requestedRange.end - requestedRange.start + 1;
    baseHeaders.set('Content-Length', String(length));
    if (rangeRes.kind === 'valid') {
      baseHeaders.set(
        'Content-Range',
        `bytes ${requestedRange.start}-${requestedRange.end}/${file.size}`
      );
      return new Response(null, { status: 206, headers: baseHeaders });
    }
    return new Response(null, { status: 200, headers: baseHeaders });
  }

  // Enforce per-IP concurrent download limit <= 4
  const ip = getClientIp(c);
  if (!downloadConcurrency.acquire(ip)) {
    return jsonError(c, 'TOO_MANY_CONCURRENT_DOWNLOADS', '单 IP 并发下载数已达上限（最多 4 个）', 429);
  }

  try {
    let chunks: Array<{
      chunkIndex: number;
      size: number;
      remoteId: string;
      remoteMeta?: string;
    }> = [];

    const driver = await getDriverForFile(c.env, file);
    if (driver.capabilities.chunked) {
      const chunkOwnerId = file.content_ref_id || file.id;
      const rows = await c.env.DB.prepare(
        'SELECT chunk_index, size, remote_id, remote_meta FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
      )
        .bind(chunkOwnerId)
        .all<{
          chunk_index: number;
          size: number;
          remote_id: string;
          remote_meta: string | null;
        }>();
      chunks = (rows.results ?? []).map((r) => ({
        chunkIndex: r.chunk_index,
        size: r.size,
        remoteId: r.remote_id,
        remoteMeta: r.remote_meta ?? undefined,
      }));
    }
    const { stream, actualRange, etag } = await driver.openDownloadStream({
      file: {
        id: file.id,
        size: file.size,
        mime: file.mime,
        storageKey: file.storage_key || `files/${file.id}`,
      },
      chunks,
      range: requestedRange,
    });

    const contentLength = actualRange.end - actualRange.start + 1;
    const isWindowed =
      actualRange.start !== 0 || actualRange.end !== file.size - 1 || rangeRes.kind === 'valid';

    baseHeaders.set('Content-Length', String(contentLength));
    if (etag) {
      baseHeaders.set('ETag', etag);
    }
    if (isWindowed) {
      baseHeaders.set(
        'Content-Range',
        `bytes ${actualRange.start}-${actualRange.end}/${file.size}`
      );
      if (driver.capabilities.chunked && file.size > TG_SINGLE_REQ_MAX_BYTES) {
        baseHeaders.set('X-OpenDrive-Windowed', '1');
      }
    }

    // Track CDN egress via signed ep param (immune to origin Host rewrite), with host fallback
    const endpoints = await getConfiguredEndpoints(c.env);
    const isCdnHost = isCdnEndpointRequest(endpoints, epParam, c.req.url);

    const quotaTask = recordQuotaDelta(c.env.DB, {
      workerRequests: 1,
      r2ClassB: file.driver === 'r2' ? 1 : 0,
      cdnEgressBytes: isCdnHost ? contentLength : 0,
    }).catch(() => {});
    try {
      c.executionCtx.waitUntil(quotaTask);
    } catch {
      await quotaTask;
    }

    const safeStream = wrapStreamWithRelease(stream, () => {
      downloadConcurrency.release(ip);
    });

    return new Response(safeStream, {
      status: isWindowed ? 206 : 200,
      headers: baseHeaders,
    });
  } catch (err) {
    downloadConcurrency.release(ip);
    console.error('Download stream error:', redactSensitiveError(err));
    return jsonError(c, 'DOWNLOAD_ERROR', '上游存储读取失败，请稍后重试', 502);
  }
});
