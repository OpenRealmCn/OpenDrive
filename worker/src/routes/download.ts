import {
  PUBLIC_SHARE_CACHE_MAX_BYTES,
  TG_SINGLE_REQ_MAX_BYTES,
  type DownloadEndpoint,
  type DriverId,
} from '@shared/types';
import { Hono } from 'hono';
import { verifyDownloadParams, type DownloadDisposition } from '../crypto/hmac';
import { getDriverForFile, getDriverForInstanceId } from '../drivers/router';
import { DriverError } from '../drivers/errors';
import { resumeExactStream, withExactContentLength } from '../utils/exactStream';
import { pipeToFixedLength } from '../utils/nativeStream';
import { resolveContentOwnerId } from '../utils/dedup';
import { verifyChunkTicket } from '../utils/downloadPlan';
import type { Env } from '../env';
import { parseIntEnv } from '../env';
import { getClientIp } from '../middleware/auth';
import { isFolderWithinShareRoot } from './shares';
import {
  acquireDownloadSlot,
  consumeDownloadRateLimit,
  downloadConcurrencyLimit,
  downloadTrafficClass,
  releaseDownloadSlot,
  type DownloadTrafficClass,
} from '../middleware/rateLimit';
import {
  getConfiguredEndpoints,
  getMonthlyQuota,
  getSetting,
  getShareDownloadMaxConcurrent,
  flushDownloadQuota,
  getEffectiveQuotaUsage,
  hasPendingDownloadQuota,
  isDownloadQuotaWriteFailed,
  noteDownloadQuota,
  recordQuotaDelta,
  scheduleDownloadQuotaFlush,
} from '../utils/quota';
import {
  evaluateDownloadQuotaBreaker,
} from '../middleware/quotaGuard';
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
 * Resolves the allowed CORS origin for cross-origin Service Worker /d/chunk fetches.
 * Allows APP_ORIGIN, WEBAUTHN_ORIGIN, and loopback dev origins.
 */
function resolveChunkCorsOrigin(env: Env, reqOrigin: string | undefined): string | null {
  if (!reqOrigin) return null;
  const normalized = reqOrigin.replace(/\/+$/, '');
  const allowed = new Set<string>();
  if (env.APP_ORIGIN) allowed.add(env.APP_ORIGIN.replace(/\/+$/, ''));
  if (env.WEBAUTHN_ORIGIN) allowed.add(env.WEBAUTHN_ORIGIN.replace(/\/+$/, ''));
  if (allowed.has(normalized)) return normalized;
  try {
    const u = new URL(normalized);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') {
      return normalized;
    }
  } catch {
    return null;
  }
  return null;
}

function applyChunkCors(headers: Headers, env: Env, reqOrigin: string | undefined): void {
  const allowed = resolveChunkCorsOrigin(env, reqOrigin);
  if (allowed) {
    headers.set('Access-Control-Allow-Origin', allowed);
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Range, If-None-Match');
    headers.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, ETag, Accept-Ranges');
    headers.set('Access-Control-Max-Age', '600');
    headers.set('Vary', 'Origin');
  }
}

function chunkJsonError(
  env: Env,
  reqOrigin: string | undefined,
  code: string,
  message: string,
  status: number
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
  });
  applyChunkCors(headers, env, reqOrigin);
  return new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers,
  });
}

// Bounded per-plan chunk request budget so a single download-plan ticket cannot be abused unlimitedly
const planChunkBudget = new Map<string, { count: number; exp: number }>();

function consumePlanChunkBudget(planId: string, maxIdx: number, exp: number): boolean {
  const now = Date.now();
  if (planChunkBudget.size > 2000) {
    for (const [k, v] of planChunkBudget.entries()) {
      if (v.exp <= now) planChunkBudget.delete(k);
    }
  }
  const maxAllowed = Math.max(16, (maxIdx + 1) * 6);
  const existing = planChunkBudget.get(planId);
  if (!existing || existing.exp <= now) {
    planChunkBudget.set(planId, { count: 1, exp });
    return true;
  }
  if (existing.count >= maxAllowed) {
    return false;
  }
  existing.count += 1;
  return true;
}

downloadRoutes.options('/chunk/:ticket/:index', (c) => {
  const headers = new Headers();
  applyChunkCors(headers, c.env, c.req.header('Origin'));
  return new Response(null, { status: 204, headers });
});

/**
 * GET /d/chunk/:ticket/:index
 * Serves a single segment/chunk for Service Worker concurrent download assembly.
 * Enforces:
 * - Short-TTL HMAC ticket bound to file, storage, exact chunk index, and byte range
 * - Live DB revalidation of file & share status (revoked/disabled/expired -> 404/410 immediately)
 * - Signed ticket class (owner vs share) rate limit + per-IP concurrency + bounded per-plan request cap
 * - Explicit CORS headers for cross-origin SW fetches
 */
async function scheduleQuota(
  c: { env: Env; executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  delta: Parameters<typeof recordQuotaDelta>[1],
  wait = false
): Promise<void> {
  const task = recordQuotaDelta(c.env.DB, delta).catch((err) => {
    console.error('Quota write failed:', err);
  });
  if (wait) {
    await task;
    return;
  }
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    await task;
  }
}

async function noteAndFlushDownload(
  c: { env: Env; executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  delta: { workerRequests?: number; downloadRequests?: number; shareDownloadRequests?: number }
): Promise<boolean> {
  noteDownloadQuota(delta);
  await flushDownloadQuota(c.env.DB);
  if (hasPendingDownloadQuota()) {
    try {
      scheduleDownloadQuotaFlush(c.env.DB, (promise) => c.executionCtx.waitUntil(promise));
    } catch {
      scheduleDownloadQuotaFlush(c.env.DB);
    }
  }
  return !isDownloadQuotaWriteFailed();
}

downloadRoutes.on(['GET', 'HEAD'], '/chunk/:ticket/:index', async (c) => {
  const reqOrigin = c.req.header('Origin');
  await noteAndFlushDownload(c, { workerRequests: 1, downloadRequests: 1 });
  const ticketRaw = c.req.param('ticket');
  const idx = Number(c.req.param('index'));
  if (!Number.isInteger(idx) || idx < 0) {
    return chunkJsonError(c.env, reqOrigin, 'INVALID_CHUNK_INDEX', '无效的分片索引', 400);
  }

  const clientIp = getClientIp(c);
  const ticket = await verifyChunkTicket(c.env, ticketRaw);
  if (!ticket) {
    const unsignedLimit = consumeDownloadRateLimit('unsigned', clientIp);
    if (!unsignedLimit.allowed) {
      c.header('Retry-After', String(unsignedLimit.retryAfterSec));
      return chunkJsonError(c.env, reqOrigin, 'RATE_LIMITED', '下载请求过于频繁，请稍后再试', 429);
    }
    return chunkJsonError(c.env, reqOrigin, 'EXPIRED_TICKET', '分片下载凭证无效或已过期', 403);
  }

  const traffic = downloadTrafficClass(ticket.st);
  if (traffic === 'share') {
    const shareCounted = await noteAndFlushDownload(c, { shareDownloadRequests: 1 });
    if (!shareCounted) {
      return chunkJsonError(c.env, reqOrigin, 'QUOTA_WRITE_FAILED', '今日请求计数写入失败，下载已临时熔断', 503);
    }
    const usage = await getEffectiveQuotaUsage(c.env.DB);
    const shareBreaker = evaluateDownloadQuotaBreaker({
      workerRequestsToday: usage.workerRequests,
      traffic: 'share',
    });
    if (shareBreaker.block) {
      return chunkJsonError(
        c.env,
        reqOrigin,
        shareBreaker.code ?? 'SHARE_DOWNLOAD_QUOTA_EXCEEDED',
        shareBreaker.message ?? '今日公开分享下载额度已用尽',
        503
      );
    }
  }
  const shareMaxConcurrent =
    traffic === 'share' ? await getShareDownloadMaxConcurrent(c.env.DB) : 32;
  const ticketLimit = consumeDownloadRateLimit(traffic, clientIp, Date.now(), shareMaxConcurrent);
  if (!ticketLimit.allowed) {
    c.header('Retry-After', String(ticketLimit.retryAfterSec));
    return chunkJsonError(c.env, reqOrigin, 'RATE_LIMITED', '下载请求过于频繁，请稍后再试', 429);
  }

  // Strictly enforce bound chunk index
  if (idx !== ticket.idx || idx > ticket.maxIdx) {
    return chunkJsonError(c.env, reqOrigin, 'CHUNK_INDEX_MISMATCH', '分片索引与凭证不匹配', 403);
  }

  // If ?start= / ?end= are supplied, they MUST match the ticket's bound byte range
  const rawQStart = c.req.query('start');
  const rawQEnd = c.req.query('end');
  if (rawQStart !== undefined || rawQEnd !== undefined) {
    const qStart = Number(rawQStart);
    const qEnd = Number(rawQEnd);
    if (
      !Number.isInteger(qStart) ||
      !Number.isInteger(qEnd) ||
      qStart !== ticket.s ||
      qEnd !== ticket.e
    ) {
      return chunkJsonError(c.env, reqOrigin, 'CHUNK_RANGE_MISMATCH', '分片字节范围与凭证不匹配', 403);
    }
  }

  // Bounded per-plan request budget
  if (!consumePlanChunkBudget(ticket.pid, ticket.maxIdx, ticket.exp)) {
    return chunkJsonError(c.env, reqOrigin, 'PLAN_QUOTA_EXCEEDED', '该下载凭证请求次数已达上限，请重新获取下载链接', 429);
  }

  // Live DB revalidation: share must still exist, be enabled, not revoked, and not expired
  if (ticket.st) {
    const share = await c.env.DB.prepare(
      `SELECT token, target_type, file_id, folder_id, enabled, revoked_at, expires_at
       FROM shares WHERE token = ?`
    )
      .bind(ticket.st)
      .first<{
        token: string;
        target_type: 'file' | 'folder';
        file_id: string | null;
        folder_id: string | null;
        enabled: number;
        revoked_at: number | null;
        expires_at: number | null;
      }>();

    if (!share || share.revoked_at !== null) {
      return chunkJsonError(c.env, reqOrigin, 'SHARE_REVOKED', '分享链接不存在或已撤销', 404);
    }
    if (share.enabled === 0) {
      return chunkJsonError(c.env, reqOrigin, 'SHARE_DISABLED', '该分享已被禁用', 410);
    }
    if (share.expires_at !== null && share.expires_at <= Date.now()) {
      return chunkJsonError(c.env, reqOrigin, 'SHARE_EXPIRED', '分享链接已过期', 410);
    }
    if (share.target_type === 'file' && share.file_id !== ticket.fid) {
      return chunkJsonError(c.env, reqOrigin, 'SHARE_MISMATCH', '文件不属于该分享', 403);
    }
  }

  // Live DB revalidation: file must still exist and not be deleted
  const file = await c.env.DB.prepare(
    `SELECT id, folder_id, name, size, mime, driver, storage_id, storage_key, content_ref_id
     FROM files WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`
  )
    .bind(ticket.fid)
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
    return chunkJsonError(c.env, reqOrigin, 'NOT_FOUND', '文件不存在或已删除', 404);
  }

  const ownerId = resolveContentOwnerId(file);
  if (ownerId !== ticket.oid) {
    return chunkJsonError(c.env, reqOrigin, 'TICKET_MISMATCH', '分片凭证与文件存储不匹配', 403);
  }
  const effectiveStorageId = file.storage_id || (file.driver === 'telegram' ? 'default-telegram' : 'default-r2');
  if (effectiveStorageId !== ticket.sid) {
    return chunkJsonError(c.env, reqOrigin, 'TICKET_MISMATCH', '分片凭证与存储实例不匹配', 403);
  }

  if (file.size === 0) {
    if (ticket.s !== 0 || ticket.e !== -1) {
      return chunkJsonError(c.env, reqOrigin, 'CHUNK_RANGE_MISMATCH', '分片字节范围越界', 403);
    }
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Content-Length': '0',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    applyChunkCors(headers, c.env, reqOrigin);
    return new Response(c.req.method === 'HEAD' ? null : new Uint8Array(0), {
      status: 200,
      headers,
    });
  }

  // Validate ticket byte bounds against current file size
  if (ticket.s < 0 || ticket.e < ticket.s || ticket.e >= file.size) {
    return chunkJsonError(c.env, reqOrigin, 'CHUNK_RANGE_MISMATCH', '分片字节范围越界', 403);
  }

  // Per-IP download concurrency limit, classified from the signed chunk ticket
  const chunkSlotId = acquireDownloadSlot(traffic, clientIp, shareMaxConcurrent);
  if (chunkSlotId == null) {
    c.header('Retry-After', '5');
    return chunkJsonError(
      c.env,
      reqOrigin,
      'TOO_MANY_CONCURRENT_DOWNLOADS',
      `当前并发下载数已达上限（最多 ${downloadConcurrencyLimit(traffic, shareMaxConcurrent)} 个），请稍后重试`,
      429
    );
  }

  let released = false;
  const releaseSlot = () => {
    if (!released) {
      released = true;
      releaseDownloadSlot(traffic, clientIp, chunkSlotId);
    }
  };

  try {
    const driver = await getDriverForInstanceId(c.env, ticket.sid);
    let segStart = ticket.s;
    let segEnd = ticket.e;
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
          const expectedStart = offset;
          const expectedEnd = offset + ch.size - 1;
          if (expectedStart !== ticket.s || expectedEnd !== ticket.e) {
            releaseSlot();
            return chunkJsonError(c.env, reqOrigin, 'CHUNK_RANGE_MISMATCH', '分片边界与存储元数据不一致', 403);
          }
          segStart = expectedStart;
          segEnd = expectedEnd;
          found = true;
          break;
        }
        offset += ch.size;
      }
      if (!found) {
        releaseSlot();
        return chunkJsonError(c.env, reqOrigin, 'CHUNK_NOT_FOUND', '分片不存在', 404);
      }
      chunks = allChunks;
    }

    const segLen = segEnd - segStart + 1;
    const intraRangeHeader = c.req.header('Range');
    let reqStart = segStart;
    let reqEnd = segEnd;
    let isSubRange = false;

    if (intraRangeHeader) {
      const parsed = parseRangeHeader(intraRangeHeader, segLen);
      if (parsed.kind === 'invalid') {
        releaseSlot();
        const errHeaders = new Headers({ 'Content-Range': `bytes */${segLen}` });
        applyChunkCors(errHeaders, c.env, reqOrigin);
        return new Response('Range Not Satisfiable', { status: 416, headers: errHeaders });
      }
      if (parsed.kind === 'valid') {
        reqStart = segStart + parsed.range.start;
        reqEnd = segStart + parsed.range.end;
        isSubRange = true;
      }
    }

    if (c.req.method === 'HEAD') {
      releaseSlot();
      const headLen = reqEnd - reqStart + 1;
      const headHeaders = new Headers({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(headLen),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      if (isSubRange) {
        headHeaders.set('Content-Range', `bytes ${reqStart - segStart}-${reqEnd - segStart}/${segLen}`);
      }
      applyChunkCors(headHeaders, c.env, reqOrigin);
      return new Response(null, { status: isSubRange ? 206 : 200, headers: headHeaders });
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

    const outLen = reqEnd - reqStart + 1;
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
    applyChunkCors(headers, c.env, reqOrigin);

    scheduleQuota(c, {
      r2ClassB: driver.type === 'r2' ? 1 : 0,
    });

    const chunkExpected = reqEnd - reqStart + 1;
    const nativeChunk = pipeToFixedLength(stream, chunkExpected, releaseSlot, (promise) => {
      try { c.executionCtx.waitUntil(promise); } catch { /* selfhost */ }
    });
    if (nativeChunk) {
      return new Response(nativeChunk, {
        status: isSubRange ? 206 : 200,
        headers,
      });
    }
    const resumedChunk = resumeExactStream({
      expectedBytes: chunkExpected,
      initial: stream,
      reopen: async (emitted) => {
        const next = await driver.openDownloadStream({
          file: {
            id: ownerId,
            size: file.size,
            mime: file.mime,
            storageKey: file.storage_key || `files/${ownerId}`,
          },
          chunks,
          range: { start: reqStart + emitted, end: reqEnd },
          maxChunks: 1,
        });
        return next.stream;
      },
    });
    const trackedStream = withExactContentLength(wrapStreamWithRelease(resumedChunk, releaseSlot), chunkExpected);
    return new Response(trackedStream, {
      status: isSubRange ? 206 : 200,
      headers,
    });
  } catch (err) {
    releaseSlot();
    console.error('Chunk download stream error:', redactSensitiveError(err));
    return chunkJsonError(c.env, reqOrigin, 'UPSTREAM_ERROR', '分片下载上游读取失败，请稍后重试', 502);
  }
});

downloadRoutes.on(['GET', 'HEAD'], '/:fileId', async (c) => {
  await noteAndFlushDownload(c, { workerRequests: 1, downloadRequests: 1 });
  const fileId = c.req.param('fileId');
  const expStr = c.req.query('exp') || '';
  const dispRaw = c.req.query('disp') || 'attach';
  const shareToken = c.req.query('share') || undefined;
  const epParam = c.req.query('ep') || undefined;
  const sig = c.req.query('sig') || '';

  const exp = Number(expStr);
  const disp: DownloadDisposition = dispRaw === 'inline' ? 'inline' : 'attach';
  const ip = getClientIp(c);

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
    const unsignedLimit = consumeDownloadRateLimit('unsigned', ip);
    if (!unsignedLimit.allowed) {
      c.header('Retry-After', String(unsignedLimit.retryAfterSec));
      return jsonError(c, 'RATE_LIMITED', '下载请求过于频繁，请稍后再试', 429);
    }
    return jsonError(c, 'INVALID_SIGNATURE', '下载链接无效或已过期，请重新获取', 403);
  }

  // Classify only after HMAC verification: `share` is bound into the signature,
  // so a client cannot promote a share URL to owner limits by stripping it.
  const traffic: DownloadTrafficClass = downloadTrafficClass(shareToken);
  if (traffic === 'share') {
    const shareCounted = await noteAndFlushDownload(c, { shareDownloadRequests: 1 });
    if (!shareCounted) {
      return jsonError(c, 'QUOTA_WRITE_FAILED', '今日请求计数写入失败，下载已临时熔断', 503);
    }
    const usage = await getEffectiveQuotaUsage(c.env.DB);
    const shareBreaker = evaluateDownloadQuotaBreaker({
      workerRequestsToday: usage.workerRequests,
      traffic: 'share',
    });
    if (shareBreaker.block) {
      return jsonError(
        c,
        shareBreaker.code ?? 'SHARE_DOWNLOAD_QUOTA_EXCEEDED',
        shareBreaker.message ?? '今日公开分享下载额度已用尽',
        503
      );
    }
  }
  const shareMaxConcurrent =
    traffic === 'share' ? await getShareDownloadMaxConcurrent(c.env.DB) : 32;
  const signedLimit = consumeDownloadRateLimit(traffic, ip, Date.now(), shareMaxConcurrent);
  if (!signedLimit.allowed) {
    c.header('Retry-After', String(signedLimit.retryAfterSec));
    return jsonError(c, 'RATE_LIMITED', '下载请求过于频繁，请稍后再试', 429);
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
      `SELECT token, file_id, folder_id, target_type, password_hash, expires_at, revoked_at, enabled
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
        enabled: number | null;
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
      share.enabled === 0 ||
      (share.expires_at !== null && share.expires_at <= Date.now())
    ) {
      return jsonError(c, 'SHARE_INVALID', '该分享已失效或被撤销', 403);
    }

    // SPEC §5.3: When R2 Class B monthly hits hard limit (8,000,000), pause public share downloads
    if (file.driver === 'r2') {
      const monthly = await getMonthlyQuota(c.env.DB).catch(() => ({
        r2ClassA: 0,
        r2ClassB: 0,
        tgUploads: 0,
        cdnEgressBytes: 0,
      }));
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
    ? await getSetting<boolean>(c.env.DB, 'public_share_cache_enabled', false).catch(() => false)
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
    return new Response(new Uint8Array(0), { status: 200, headers: baseHeaders });
  }

  // HEAD request: return metadata headers without opening upstream stream.
  if (c.req.method === 'HEAD') {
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

  // Enforce per-IP concurrent download limit from the signed traffic class
  const slotId = acquireDownloadSlot(traffic, ip, shareMaxConcurrent);
  if (slotId == null) {
    c.header('Retry-After', '5');
    return jsonError(
      c,
      'TOO_MANY_CONCURRENT_DOWNLOADS',
      `单 IP 并发下载数已达上限（最多 ${downloadConcurrencyLimit(traffic, shareMaxConcurrent)} 个）`,
      429
    );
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

    // Promise the full requested range. Drivers may window a long multi-chunk
    // range to stay inside the subrequest budget; resumeExactStream continues
    // from the next byte instead of returning a short success.
    const contentLength = requestedRange.end - requestedRange.start + 1;
    const isWindowed = rangeRes.kind === 'valid';

    baseHeaders.set('Content-Length', String(contentLength));
    if (etag) {
      baseHeaders.set('ETag', etag);
    }
    if (isWindowed) {
      baseHeaders.set(
        'Content-Range',
        `bytes ${requestedRange.start}-${requestedRange.end}/${file.size}`
      );
      if (driver.capabilities.chunked && file.size > TG_SINGLE_REQ_MAX_BYTES) {
        baseHeaders.set('X-OpenDrive-Windowed', '1');
      }
    }

    // Track CDN egress via signed ep param (immune to origin Host rewrite), with host fallback
    const endpoints = await getConfiguredEndpoints(c.env).catch(() => []);
    const isCdnHost = isCdnEndpointRequest(endpoints, epParam, c.req.url);

    scheduleQuota(c, {
      r2ClassB: file.driver === 'r2' ? 1 : 0,
      cdnEgressBytes: isCdnHost ? contentLength : 0,
    });

    const nativeBody = pipeToFixedLength(stream, contentLength, () => {
      releaseDownloadSlot(traffic, ip, slotId);
    }, (promise) => {
      try { c.executionCtx.waitUntil(promise); } catch { /* selfhost */ }
    });
    if (nativeBody) {
      return new Response(nativeBody, {
        status: isWindowed ? 206 : 200,
        headers: baseHeaders,
      });
    }

    const resumed = resumeExactStream({
      expectedBytes: contentLength,
      initial: stream,
      reopen: async (emitted) => {
        const next = await driver.openDownloadStream({
          file: {
            id: file.id,
            size: file.size,
            mime: file.mime,
            storageKey: file.storage_key || `files/${file.id}`,
          },
          chunks,
          range: { start: requestedRange.start + emitted, end: requestedRange.end },
        });
        return next.stream;
      },
    });
    const safeStream = withExactContentLength(wrapStreamWithRelease(resumed, () => {
      releaseDownloadSlot(traffic, ip, slotId);
    }), contentLength);

    return new Response(safeStream, {
      status: isWindowed ? 206 : 200,
      headers: baseHeaders,
    });
  } catch (err) {
    releaseDownloadSlot(traffic, ip, slotId);
    console.error('Download stream error:', redactSensitiveError(err));
    if (err instanceof DriverError) {
      return jsonError(c, 'DOWNLOAD_ERROR', err.message || '上游存储读取失败，请稍后重试', err.status === 504 ? 504 : 502);
    }
    return jsonError(c, 'DOWNLOAD_ERROR', '上游存储读取失败，请稍后重试', 502);
  }
});
